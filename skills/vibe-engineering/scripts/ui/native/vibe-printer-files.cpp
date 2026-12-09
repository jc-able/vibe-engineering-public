// vibe-printer-files: EXPERIMENTAL, READ-ONLY browser for a Bambu Lab printer's own storage.
//
// Newer printers (X2D, H2D, ...) keep their time-lapses and print files in internal storage that FTPS
// can't see. Bambu Studio reaches it through its optional "BambuSource" plug-in, which opens a tunnel
// to the printer on port 6000 and carries small JSON requests (plus binary payloads) over a control
// stream. This helper loads that plug-in at runtime (it never ships with this repo) and speaks just
// enough of the protocol to LIST files, fetch a THUMBNAIL and DOWNLOAD a file.
//
// It never deletes, uploads, renames or prints anything: those request types are not implemented.
//
// Build:   clang++ -std=c++17 -O2 -o vibe-printer-files vibe-printer-files.cpp   (Linux: add -ldl -pthread)
// Usage:   vibe-printer-files --check
//          vibe-printer-files --list timelapse|model [--storage internal]
//          vibe-printer-files --thumbnail <path> --out <file> [--storage internal]
//          vibe-printer-files --subfile <path#member> --out <file> [--storage internal]
//          vibe-printer-files --batch <members.json> [--storage internal]   (JSON array of {member, out})
//          vibe-printer-files --download <path> --out <file> [--max-bytes N]
// Settings come from the environment, never argv (argv is visible to every local user):
//   VIBE_PF_HOST, VIBE_PF_CODE (LAN access code), VIBE_PF_SERIAL (optional),
//   VIBE_PF_DEV_VER (printer firmware, optional), VIBE_PF_CLI_ID, VIBE_PF_CLI_VER, VIBE_PF_NET_VER (optional),
//   VIBE_PF_LIB (plug-in path), VIBE_PF_TIMEOUT_MS, VIBE_PF_URL_STYLE (plain|dot), VIBE_PF_DEBUG=1 (plug-in log to stderr).
// Output: one JSON object per line on stdout. Failures print {"ok":false,"error":"...","stage":"..."} and exit non-zero.

#include <dlfcn.h>
#include <signal.h>
#include <unistd.h>

#include <cctype>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

// ---------------------------------------------------------------------------
// The plug-in's C interface (only what this helper uses)
// ---------------------------------------------------------------------------

extern "C" {
typedef void *PfTunnel;
typedef void (*PfLogger)(void *context, int level, char const *msg);

struct PfSample {
    int itrack;
    int size;
    int flags;
    unsigned char const *buffer;
    unsigned long long decode_time;
};

typedef int (*PfCreateFn)(PfTunnel *tunnel, char const *url);
typedef void (*PfSetLoggerFn)(PfTunnel tunnel, PfLogger logger, void *context);
typedef int (*PfOpenFn)(PfTunnel tunnel);
typedef int (*PfStartStreamFn)(PfTunnel tunnel, bool video);
typedef int (*PfStartStreamExFn)(PfTunnel tunnel, int type);
typedef int (*PfReadSampleFn)(PfTunnel tunnel, PfSample *sample);
typedef int (*PfSendMessageFn)(PfTunnel tunnel, int ctrl, char const *data, int len);
typedef void (*PfCloseFn)(PfTunnel tunnel);
typedef void (*PfDestroyFn)(PfTunnel tunnel);
typedef char const *(*PfLastErrorFn)();
typedef void (*PfFreeLogMsgFn)(char const *msg);
}

namespace {

// Return codes of the plug-in's calls.
constexpr int PF_OK = 0;
constexpr int PF_STREAM_END = 1;
constexpr int PF_WOULD_BLOCK = 2;

// The control stream the file browser uses, and the read-only request types.
constexpr int CTRL_STREAM = 0x3001;
constexpr int CMD_LIST_INFO = 0x0001;
constexpr int CMD_SUB_FILE = 0x0002;
constexpr int CMD_FILE_DOWNLOAD = 0x0004;
// Deliberately absent: delete (0x0003), upload (0x0005) and anything else that changes the printer.

// Reply codes from the printer.
constexpr int R_SUCCESS = 0;
constexpr int R_CONTINUE = 1;

// Exit codes (internal-storage.mjs maps them to plain reasons).
constexpr int EXIT_USAGE = 2;
constexpr int EXIT_NO_PLUGIN = 3;
constexpr int EXIT_CONNECT = 4;
constexpr int EXIT_REFUSED = 5;
constexpr int EXIT_TIMEOUT = 6;
constexpr int EXIT_IO = 7;

using Clock = std::chrono::steady_clock;

std::string g_secret; // the access code, scrubbed from anything we print

std::string envOr(const char *name, const std::string &fallback = {}) {
    const char *v = std::getenv(name);
    return v && *v ? std::string(v) : fallback;
}

std::string scrub(std::string s) {
    if (!g_secret.empty()) {
        for (size_t at = s.find(g_secret); at != std::string::npos; at = s.find(g_secret, at)) s.replace(at, g_secret.size(), "***");
    }
    for (size_t at = s.find("passwd="); at != std::string::npos; at = s.find("passwd=", at + 7)) {
        size_t end = s.find_first_of("&\" \n", at + 7);
        s.replace(at + 7, (end == std::string::npos ? s.size() : end) - at - 7, "***");
    }
    return s;
}

// ---------------------------------------------------------------------------
// A small JSON value, parser and writer (enough for the printer's replies)
// ---------------------------------------------------------------------------

struct Json {
    enum Kind { Null, Bool, Number, String, Array, Object } kind = Null;
    bool b = false;
    double num = 0;
    bool isInt = false;
    long long i = 0;
    std::string str;
    std::vector<Json> arr;
    std::vector<std::pair<std::string, Json>> obj;

    const Json *get(const std::string &key) const {
        if (kind != Object) return nullptr;
        for (auto &kv : obj)
            if (kv.first == key) return &kv.second;
        return nullptr;
    }
    long long asInt(long long fallback = 0) const {
        if (kind == Number) return isInt ? i : (long long)num;
        if (kind == Bool) return b ? 1 : 0;
        if (kind == String && !str.empty()) {
            char *end = nullptr;
            long long v = std::strtoll(str.c_str(), &end, 10);
            return end && *end == 0 ? v : fallback;
        }
        return fallback;
    }
    std::string asString() const { return kind == String ? str : std::string(); }
    bool truthy() const { return (kind == Bool && b) || (kind == Number && asInt() != 0) || (kind == String && (str == "true" || str == "1")); }
};

struct JsonParser {
    const char *p;
    const char *end;
    bool ok = true;

    void ws() {
        while (p < end && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) ++p;
    }
    bool lit(const char *s) {
        size_t n = std::strlen(s);
        if ((size_t)(end - p) >= n && std::memcmp(p, s, n) == 0) {
            p += n;
            return true;
        }
        return false;
    }
    static void utf8(std::string &out, unsigned cp) {
        if (cp < 0x80) out += (char)cp;
        else if (cp < 0x800) out += (char)(0xC0 | (cp >> 6)), out += (char)(0x80 | (cp & 0x3F));
        else if (cp < 0x10000) out += (char)(0xE0 | (cp >> 12)), out += (char)(0x80 | ((cp >> 6) & 0x3F)), out += (char)(0x80 | (cp & 0x3F));
        else out += (char)(0xF0 | (cp >> 18)), out += (char)(0x80 | ((cp >> 12) & 0x3F)), out += (char)(0x80 | ((cp >> 6) & 0x3F)), out += (char)(0x80 | (cp & 0x3F));
    }
    bool hex4(unsigned &v) {
        if (end - p < 4) return false;
        v = 0;
        for (int k = 0; k < 4; ++k) {
            char c = *p++;
            v <<= 4;
            if (c >= '0' && c <= '9') v |= c - '0';
            else if (c >= 'a' && c <= 'f') v |= c - 'a' + 10;
            else if (c >= 'A' && c <= 'F') v |= c - 'A' + 10;
            else return false;
        }
        return true;
    }
    bool string(std::string &out) {
        if (p >= end || *p != '"') return false;
        ++p;
        while (p < end && *p != '"') {
            char c = *p++;
            if (c != '\\') {
                out += c;
                continue;
            }
            if (p >= end) return false;
            char e = *p++;
            switch (e) {
            case '"': out += '"'; break;
            case '\\': out += '\\'; break;
            case '/': out += '/'; break;
            case 'b': out += '\b'; break;
            case 'f': out += '\f'; break;
            case 'n': out += '\n'; break;
            case 'r': out += '\r'; break;
            case 't': out += '\t'; break;
            case 'u': {
                unsigned cp = 0;
                if (!hex4(cp)) return false;
                if (cp >= 0xD800 && cp <= 0xDBFF && end - p >= 6 && p[0] == '\\' && p[1] == 'u') {
                    p += 2;
                    unsigned lo = 0;
                    if (!hex4(lo)) return false;
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                }
                utf8(out, cp);
                break;
            }
            default: return false;
            }
        }
        if (p >= end) return false;
        ++p;
        return true;
    }
    Json value(int depth = 0) {
        Json v;
        if (depth > 64) {
            ok = false;
            return v;
        }
        ws();
        if (p >= end) {
            ok = false;
            return v;
        }
        if (*p == '{') {
            ++p;
            v.kind = Json::Object;
            ws();
            if (p < end && *p == '}') {
                ++p;
                return v;
            }
            while (ok) {
                ws();
                std::string key;
                if (!string(key)) {
                    ok = false;
                    break;
                }
                ws();
                if (p >= end || *p != ':') {
                    ok = false;
                    break;
                }
                ++p;
                Json child = value(depth + 1);
                v.obj.emplace_back(std::move(key), std::move(child));
                ws();
                if (p < end && *p == ',') {
                    ++p;
                    continue;
                }
                if (p < end && *p == '}') {
                    ++p;
                    break;
                }
                ok = false;
            }
        } else if (*p == '[') {
            ++p;
            v.kind = Json::Array;
            ws();
            if (p < end && *p == ']') {
                ++p;
                return v;
            }
            while (ok) {
                v.arr.push_back(value(depth + 1));
                ws();
                if (p < end && *p == ',') {
                    ++p;
                    continue;
                }
                if (p < end && *p == ']') {
                    ++p;
                    break;
                }
                ok = false;
            }
        } else if (*p == '"') {
            v.kind = Json::String;
            if (!string(v.str)) ok = false;
        } else if (lit("true")) {
            v.kind = Json::Bool, v.b = true;
        } else if (lit("false")) {
            v.kind = Json::Bool, v.b = false;
        } else if (lit("null")) {
            v.kind = Json::Null;
        } else {
            const char *start = p;
            bool isInt = true;
            if (p < end && (*p == '-' || *p == '+')) ++p;
            while (p < end && ((*p >= '0' && *p <= '9') || *p == '.' || *p == 'e' || *p == 'E' || *p == '-' || *p == '+')) {
                if (*p == '.' || *p == 'e' || *p == 'E') isInt = false;
                ++p;
            }
            if (p == start) {
                ok = false;
                return v;
            }
            std::string text(start, p - start);
            v.kind = Json::Number;
            v.num = std::strtod(text.c_str(), nullptr);
            v.isInt = isInt;
            if (isInt) v.i = std::strtoll(text.c_str(), nullptr, 10);
        }
        return v;
    }
};

bool parseJson(const std::string &text, Json &out) {
    JsonParser parser{text.data(), text.data() + text.size()};
    out = parser.value();
    parser.ws();
    return parser.ok;
}

std::string quote(const std::string &s) {
    std::string out = "\"";
    for (unsigned char c : s) {
        switch (c) {
        case '"': out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default:
            if (c < 0x20) {
                char buf[8];
                std::snprintf(buf, sizeof buf, "\\u%04x", c);
                out += buf;
            } else {
                out += (char)c;
            }
        }
    }
    return out + "\"";
}

std::string dump(const Json &v) {
    switch (v.kind) {
    case Json::Null: return "null";
    case Json::Bool: return v.b ? "true" : "false";
    case Json::Number: {
        if (v.isInt) return std::to_string(v.i);
        char buf[64];
        std::snprintf(buf, sizeof buf, "%.17g", v.num);
        return buf;
    }
    case Json::String: return quote(v.str);
    case Json::Array: {
        std::string out = "[";
        for (size_t k = 0; k < v.arr.size(); ++k) out += (k ? "," : "") + dump(v.arr[k]);
        return out + "]";
    }
    case Json::Object: {
        std::string out = "{";
        for (size_t k = 0; k < v.obj.size(); ++k) out += (k ? "," : "") + quote(v.obj[k].first) + ":" + dump(v.obj[k].second);
        return out + "}";
    }
    }
    return "null";
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

// The plug-in prints its own debug lines to stdout, so our protocol lines go to a private copy of the
// original stdout and file descriptor 1 is pointed at stderr (see isolateStdout()).
FILE *g_out = nullptr;

void isolateStdout() {
    std::fflush(stdout);
    int fd = dup(1);
    g_out = fd >= 0 ? fdopen(fd, "w") : nullptr;
    if (!g_out) {
        g_out = stdout;
        return;
    }
    dup2(2, 1);
}

std::mutex g_emitMutex;

void emit(const std::string &line) {
    std::lock_guard<std::mutex> lock(g_emitMutex);
    FILE *out = g_out ? g_out : stdout;
    std::fwrite(line.data(), 1, line.size(), out);
    std::fputc('\n', out);
    std::fflush(out);
}

[[noreturn]] void quit(int code) {
    if (g_out) std::fflush(g_out);
    std::fflush(stdout);
    std::fflush(stderr);
    // The plug-in may keep worker threads alive after Close/Destroy; skip global destructors.
    std::_Exit(code);
}

[[noreturn]] void fail(int code, const std::string &stage, const std::string &message, int printerCode = 0) {
    std::string line = "{\"ok\":false,\"stage\":" + quote(stage) + ",\"error\":" + quote(scrub(message));
    if (printerCode) line += ",\"code\":" + std::to_string(printerCode);
    emit(line + "}");
    quit(code);
}

// ---------------------------------------------------------------------------
// Plug-in loading
// ---------------------------------------------------------------------------

struct Plugin {
    std::string path;
    PfCreateFn create = nullptr;
    PfSetLoggerFn setLogger = nullptr;
    PfOpenFn open = nullptr;
    PfStartStreamFn startStream = nullptr;
    PfStartStreamExFn startStreamEx = nullptr;
    PfReadSampleFn readSample = nullptr;
    PfSendMessageFn sendMessage = nullptr;
    PfCloseFn close = nullptr;
    PfDestroyFn destroy = nullptr;
    PfLastErrorFn lastError = nullptr;
    PfFreeLogMsgFn freeLogMsg = nullptr;
};

bool fileExists(const std::string &p) { return access(p.c_str(), R_OK) == 0; }

std::vector<std::string> pluginCandidates() {
    std::vector<std::string> out;
    const std::string override_ = envOr("VIBE_PF_LIB");
    if (!override_.empty()) {
        out.push_back(override_);
        return out;
    }
    const std::string home = envOr("HOME", "/");
#if defined(__APPLE__)
    out.push_back(home + "/Library/Application Support/BambuStudio/plugins/libBambuSource.dylib");
    out.push_back("/Applications/BambuStudio.app/Contents/MacOS/libBambuSource.dylib");
#else
    const std::string xdg = envOr("XDG_CONFIG_HOME", home + "/.config");
    out.push_back(xdg + "/BambuStudio/plugins/libBambuSource.so");
    out.push_back(home + "/.var/app/com.bambulab.BambuStudio/config/BambuStudio/plugins/libBambuSource.so");
#endif
    return out;
}

Plugin loadPlugin() {
    Plugin plug;
    std::string tried;
    void *handle = nullptr;
    for (auto &candidate : pluginCandidates()) {
        if (!fileExists(candidate)) {
            tried += (tried.empty() ? "" : ", ") + candidate;
            continue;
        }
        handle = dlopen(candidate.c_str(), RTLD_NOW | RTLD_LOCAL);
        if (handle) {
            plug.path = candidate;
            break;
        }
        const char *err = dlerror();
        fail(EXIT_NO_PLUGIN, "plugin", "Bambu Studio's media plug-in could not be loaded (" + std::string(err ? err : "unknown error") + ")");
    }
    if (!handle) fail(EXIT_NO_PLUGIN, "plugin", "Bambu Studio's media plug-in (libBambuSource) was not found. Looked in: " + tried);
    auto sym = [&](const char *name) { return dlsym(handle, name); };
    plug.create = (PfCreateFn)sym("Bambu_Create");
    plug.setLogger = (PfSetLoggerFn)sym("Bambu_SetLogger");
    plug.open = (PfOpenFn)sym("Bambu_Open");
    plug.startStream = (PfStartStreamFn)sym("Bambu_StartStream");
    plug.startStreamEx = (PfStartStreamExFn)sym("Bambu_StartStreamEx");
    plug.readSample = (PfReadSampleFn)sym("Bambu_ReadSample");
    plug.sendMessage = (PfSendMessageFn)sym("Bambu_SendMessage");
    plug.close = (PfCloseFn)sym("Bambu_Close");
    plug.destroy = (PfDestroyFn)sym("Bambu_Destroy");
    plug.lastError = (PfLastErrorFn)sym("Bambu_GetLastErrorMsg");
    plug.freeLogMsg = (PfFreeLogMsgFn)sym("Bambu_FreeLogMsg");
    if (!plug.create || !plug.open || !(plug.startStream || plug.startStreamEx) || !plug.readSample || !plug.sendMessage || !plug.close || !plug.destroy)
        fail(EXIT_NO_PLUGIN, "plugin", "this version of Bambu Studio's media plug-in is missing functions this helper needs");
    return plug;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

struct Reply {
    int result = 0;
    long long sequence = -1;
    Json body;                 // "reply" object
    std::string data;          // binary payload after the JSON header
    bool isNotify = false;
};

bool g_debug = false;
Plugin *g_plugin = nullptr;

void pluginLog(void *, int level, char const *msg) {
    if (msg) {
        if (g_debug) std::fprintf(stderr, "[plugin %d] %s\n", level, scrub(msg).c_str());
        if (g_plugin && g_plugin->freeLogMsg) g_plugin->freeLogMsg(msg);
    }
}

std::string lastPluginError(Plugin &plug) {
    const char *msg = plug.lastError ? plug.lastError() : nullptr;
    std::string text = msg && *msg ? scrub(msg) : std::string();
    return text == "Unknown error!" ? std::string() : text; // the plug-in's generic text adds nothing
}

bool safeUrlValue(const std::string &v) { return v.find_first_of("&?# \t\r\n") == std::string::npos; }

std::string buildUrl() {
    const std::string host = envOr("VIBE_PF_HOST");
    const std::string code = envOr("VIBE_PF_CODE");
    if (host.empty() || code.empty()) fail(EXIT_USAGE, "config", "VIBE_PF_HOST and VIBE_PF_CODE must be set");
    if (!safeUrlValue(host) || !safeUrlValue(code)) fail(EXIT_USAGE, "config", "the printer address or access code contains characters that can't be used");
    g_secret = code;
    // Bambu Studio's LAN file browser uses this form; some builds put a "." after the host (VIBE_PF_URL_STYLE=dot).
    std::string url = "bambu:///local/" + host + (envOr("VIBE_PF_URL_STYLE") == "dot" ? "." : "") + "?port=6000&user=bblp&passwd=" + code;
    const char *extras[][2] = {{"device", "VIBE_PF_SERIAL"}, {"net_ver", "VIBE_PF_NET_VER"}, {"dev_ver", "VIBE_PF_DEV_VER"}, {"cli_id", "VIBE_PF_CLI_ID"}, {"cli_ver", "VIBE_PF_CLI_VER"}};
    for (auto &kv : extras) {
        const std::string v = envOr(kv[1]);
        if (!v.empty() && safeUrlValue(v)) url += std::string("&") + kv[0] + "=" + v;
    }
    return url;
}

class Session {
public:
    explicit Session(Plugin &plug) : plug_(plug) {}

    void connect(Clock::time_point deadline) {
        const std::string url = buildUrl();
        int ret = plug_.create(&tunnel_, url.c_str());
        if (ret != 0 || !tunnel_) fail(EXIT_CONNECT, "connect", "the media plug-in could not create a connection (" + std::to_string(ret) + ") " + lastPluginError(plug_));
        if (plug_.setLogger) plug_.setLogger(tunnel_, pluginLog, nullptr);
        ret = plug_.open(tunnel_);
        if (ret != 0) fail(EXIT_CONNECT, "connect", "could not reach the printer on port 6000 (" + std::to_string(ret) + "); check that it is on and on this network " + lastPluginError(plug_));
        for (;;) {
            ret = plug_.startStreamEx ? plug_.startStreamEx(tunnel_, CTRL_STREAM) : plug_.startStream(tunnel_, false);
            if (ret != PF_WOULD_BLOCK) break;
            if (Clock::now() > deadline) fail(EXIT_TIMEOUT, "connect", "the printer did not answer in time");
            std::this_thread::sleep_for(std::chrono::milliseconds(100));
        }
        if (ret == PF_STREAM_END) fail(EXIT_REFUSED, "connect", "the printer is busy with another file browser session (Bambu Studio or Bambu Handy); try again in a minute");
        if (ret != 0) fail(EXIT_CONNECT, "connect", "the printer refused the file browser connection (" + std::to_string(ret) + ") " + lastPluginError(plug_));
        connected_ = true;
    }

    // Sends one request; returns its sequence number.
    long long send(int cmdtype, const std::string &reqJson, Clock::time_point deadline) {
        long long seq = nextSeq_++;
        const std::string msg = "{\"cmdtype\":" + std::to_string(cmdtype) + ",\"sequence\":" + std::to_string(seq) + ",\"req\":" + reqJson + "}";
        if (g_debug) std::fprintf(stderr, ">>> %s\n", scrub(msg).c_str());
        for (;;) {
            int n = plug_.sendMessage(tunnel_, CTRL_STREAM, msg.c_str(), (int)msg.size());
            if (n == PF_OK) return seq;
            if (n != PF_WOULD_BLOCK) fail(EXIT_CONNECT, "send", "the connection to the printer dropped while sending a request (" + std::to_string(n) + ")");
            if (Clock::now() > deadline) fail(EXIT_TIMEOUT, "send", "the printer did not accept the request in time");
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
    }

    // Waits for the next reply (skipping notifications) for `seq`. With `timedOut`, a timeout returns
    // an empty reply and sets the flag instead of ending the program.
    Reply receive(long long seq, Clock::time_point deadline, bool *timedOut = nullptr) {
        for (;;) {
            PfSample sample{};
            int n = plug_.readSample(tunnel_, &sample);
            if (n == PF_OK) {
                Reply r;
                if (!decode(sample, r)) continue;
                if (r.isNotify) continue;
                // A request the printer could not parse comes back with sequence 0xFFFFFFFF (or -1).
                bool unaddressed = r.sequence == 0xFFFFFFFFLL || r.sequence < 0;
                if (r.sequence != seq && !(unaddressed && r.result != R_SUCCESS)) continue;
                return r;
            }
            if (n == PF_STREAM_END) fail(EXIT_CONNECT, "receive", "the printer closed the connection");
            if (n != PF_WOULD_BLOCK) fail(EXIT_CONNECT, "receive", "the connection to the printer failed (" + std::to_string(n) + ") " + lastPluginError(plug_));
            if (Clock::now() > deadline) {
                if (timedOut) {
                    *timedOut = true;
                    return Reply{};
                }
                fail(EXIT_TIMEOUT, "receive", "the printer did not answer in time");
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }
    }

    void close() {
        if (tunnel_) {
            plug_.close(tunnel_);
            plug_.destroy(tunnel_);
            tunnel_ = nullptr;
        }
    }

private:
    // A sample is a compact JSON header, a blank line, then an optional binary payload.
    static bool decode(const PfSample &s, Reply &r) {
        if (!s.buffer || s.size <= 0) return false;
        const char *buf = (const char *)s.buffer;
        size_t size = (size_t)s.size;
        size_t headerEnd = size, dataStart = size;
        for (size_t k = 0; k + 1 < size; ++k) {
            if (buf[k] == '\n' && buf[k + 1] == '\n') {
                headerEnd = k;
                dataStart = k + 2;
                break;
            }
        }
        std::string header(buf, headerEnd);
        Json root;
        if (!parseJson(header, root) || root.kind != Json::Object) {
            if (g_debug) std::fprintf(stderr, "<<< (unparsed %zu bytes)\n", size);
            return false;
        }
        if (g_debug) std::fprintf(stderr, "<<< %s (+%zu bytes)\n", scrub(header.substr(0, 600)).c_str(), size - dataStart);
        const Json *result = root.get("result");
        if (result && result->kind != Json::Null) {
            r.result = (int)result->asInt();
            if (const Json *seq = root.get("sequence")) r.sequence = seq->asInt(-1);
            if (const Json *reply = root.get("reply")) r.body = *reply;
        } else {
            r.isNotify = true;
            if (const Json *seq = root.get("sequence")) r.sequence = seq->asInt(-1);
            if (const Json *notify = root.get("notify")) r.body = *notify;
        }
        if (dataStart < size) r.data.assign(buf + dataStart, size - dataStart);
        return true;
    }

    Plugin &plug_;
    PfTunnel tunnel_ = nullptr;
    bool connected_ = false;
    long long nextSeq_ = 0;
};

// Plain words for the printer's error codes.
std::string printerError(int code) {
    switch (code) {
    case 2: return "the printer could not read the request";
    case 3: return "the connection to the printer broke";
    case 4: return "the request was cancelled";
    case 5: return "the printer is busy; try again in a minute";
    case 6: return "the printer timed out";
    case 10: return "that file doesn't exist on the printer";
    case 11: return "that file name isn't valid on the printer";
    case 12: return "the file is empty or has no thumbnail";
    case 13: return "the printer could not open the file";
    case 14: return "the printer could not read the file";
    case 15: return "the file failed its check";
    case 16: return "the printer doesn't support that file type";
    case 17: return "that storage isn't available on the printer";
    case 18: return "the printer's firmware doesn't support this request";
    default: return "the printer answered with error " + std::to_string(code);
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

struct Args {
    std::string cmd;
    std::string target;   // list type or file path
    std::string out;
    std::string storage;
    long long maxBytes = 4LL * 1024 * 1024 * 1024;
};

long long timeoutMs(long long fallback) {
    const std::string v = envOr("VIBE_PF_TIMEOUT_MS");
    long long n = v.empty() ? 0 : std::atoll(v.c_str());
    return n > 0 ? n : fallback;
}

std::string storageField(const Args &a) { return a.storage.empty() ? std::string() : ",\"storage\":" + quote(a.storage); }

bool writeFile(const std::string &path, const std::string &data) {
    const std::string tmp = path + ".part";
    FILE *f = std::fopen(tmp.c_str(), "wb");
    if (!f) return false;
    bool ok = std::fwrite(data.data(), 1, data.size(), f) == data.size();
    ok = std::fclose(f) == 0 && ok;
    if (!ok || std::rename(tmp.c_str(), path.c_str()) != 0) {
        std::remove(tmp.c_str());
        return false;
    }
    return true;
}

void cmdCheck(const std::string &pluginPath) {
    // Opening the control stream is the check: the printer only allows it with the right access code.
    std::string lib = pluginPath.substr(pluginPath.find_last_of('/') + 1);
    emit("{\"ok\":true,\"event\":\"check\",\"connected\":true,\"plugin\":" + quote(lib) + "}");
}

void cmdList(Session &s, const Args &a, Clock::time_point deadline) {
    if (a.target != "timelapse" && a.target != "model" && a.target != "video") fail(EXIT_USAGE, "usage", "--list takes timelapse or model");
    long long seq = s.send(CMD_LIST_INFO, "{\"type\":" + quote(a.target) + storageField(a) + ",\"api_version\":2,\"notify\":\"DETAIL\"}", deadline);
    Json files;
    files.kind = Json::Array;
    Json extra;
    extra.kind = Json::Object;
    for (;;) {
        Reply r = s.receive(seq, deadline);
        if (r.result != R_SUCCESS && r.result != R_CONTINUE) fail(EXIT_REFUSED, "list", printerError(r.result), r.result);
        for (auto &kv : r.body.obj) {
            if (kv.first == "file_lists") {
                if (kv.second.kind == Json::Array)
                    for (auto &f : kv.second.arr) files.arr.push_back(f);
            } else if (kv.second.kind != Json::Array && kv.second.kind != Json::Object) {
                extra.obj.push_back(kv); // small scalar fields (dir_refresh_cnt, start), kept for diagnosis
            }
        }
        if (r.result == R_SUCCESS) break;
    }
    emit("{\"ok\":true,\"event\":\"list\",\"type\":" + quote(a.target) + ",\"storage\":" + quote(a.storage) + ",\"files\":" + dump(files) +
         ",\"extra\":" + dump(extra) + "}");
}

// Fetches one member of a file ("<path>#thumbnail" for a video, "<path>#Metadata/plate_1.png" for a 3MF)
// into `out`. Returns 0 on success, else a printer error code (or -1 for a local write error).
int fetchMember(Session &s, const std::string &member, const std::string &storage, const std::string &out, long long maxBytes,
                Clock::time_point deadline, std::string &mimetype, size_t &bytes) {
    std::string req = "{\"paths\":[" + quote(member) + "]" + (storage.empty() ? std::string() : ",\"storage\":" + quote(storage)) + "}";
    long long seq = s.send(CMD_SUB_FILE, req, deadline);
    std::string data;
    for (;;) {
        Reply r = s.receive(seq, deadline);
        if (r.result != R_SUCCESS && r.result != R_CONTINUE) return r.result;
        long long size = r.body.get("size") ? r.body.get("size")->asInt() : (long long)r.data.size();
        if (size == 0 && data.empty()) return 12; // no such member / empty
        if (const Json *m = r.body.get("mimetype")) mimetype = m->asString();
        data += r.data;
        if ((long long)data.size() > maxBytes) return -2;
        // A large member arrives in several samples marked "continue": true.
        const Json *cont = r.body.get("continue");
        if (!(cont && cont->truthy())) break;
    }
    if (!writeFile(out, data)) return -1;
    bytes = data.size();
    return 0;
}

std::string memberError(int code) {
    if (code == -1) return "could not write the output file";
    if (code == -2) return "the file is larger than allowed";
    return printerError(code);
}

void emitMember(const std::string &member, int code, const std::string &mimetype, size_t bytes) {
    if (code == 0)
        emit("{\"ok\":true,\"event\":\"subfile\",\"member\":" + quote(member) + ",\"bytes\":" + std::to_string(bytes) + ",\"mimetype\":" + quote(mimetype) + "}");
    else
        emit("{\"ok\":false,\"event\":\"subfile\",\"member\":" + quote(member) + ",\"error\":" + quote(memberError(code)) +
             (code > 0 ? ",\"code\":" + std::to_string(code) : std::string()) + "}");
}

void cmdSubFile(Session &s, const Args &a, const std::string &member, Clock::time_point deadline) {
    if (a.out.empty()) fail(EXIT_USAGE, "usage", "--out <file> is required");
    std::string mimetype;
    size_t bytes = 0;
    int code = fetchMember(s, member, a.storage, a.out, a.maxBytes, deadline, mimetype, bytes);
    if (code != 0) fail(code == -1 ? EXIT_IO : EXIT_REFUSED, "subfile", memberError(code), code > 0 ? code : 0);
    emitMember(member, 0, mimetype, bytes);
}

std::string lower(std::string s) {
    for (auto &c : s) c = (char)std::tolower((unsigned char)c);
    return s;
}

bool endsWith(const std::string &s, const std::string &suffix) {
    return s.size() >= suffix.size() && s.compare(s.size() - suffix.size(), suffix.size(), suffix) == 0;
}

void cmdThumbnail(Session &s, const Args &a, Clock::time_point deadline) {
    std::string member = a.target;
    if (member.find('#') == std::string::npos) {
        // Print files carry their preview inside the 3MF; videos have a "#thumbnail" member.
        member += endsWith(lower(member), ".3mf") ? "#Metadata/plate_1.png" : "#thumbnail";
    }
    cmdSubFile(s, a, member, deadline);
}

// Several members over one connection: the batch file is a JSON array of {"member": "...", "out": "..."}.
// Each member reports its own line; one missing member doesn't stop the rest.
void cmdBatch(Session &s, const Args &a, Clock::time_point deadline) {
    FILE *f = std::fopen(a.target.c_str(), "rb");
    if (!f) fail(EXIT_USAGE, "usage", "could not read the batch file");
    std::string text;
    char buf[8192];
    for (size_t n; (n = std::fread(buf, 1, sizeof buf, f)) > 0;) text.append(buf, n);
    std::fclose(f);
    Json list;
    if (!parseJson(text, list) || list.kind != Json::Array) fail(EXIT_USAGE, "usage", "the batch file must be a JSON array");
    if (list.arr.size() > 200) fail(EXIT_USAGE, "usage", "the batch file lists too many members");
    size_t okCount = 0;
    for (auto &item : list.arr) {
        const Json *member = item.get("member");
        const Json *out = item.get("out");
        if (!member || !out || member->asString().empty() || out->asString().empty()) continue;
        std::string mimetype;
        size_t bytes = 0;
        int code = fetchMember(s, member->asString(), a.storage, out->asString(), a.maxBytes, deadline, mimetype, bytes);
        emitMember(member->asString(), code, mimetype, bytes);
        if (code == 0) ++okCount;
    }
    emit("{\"ok\":true,\"event\":\"batch\",\"fetched\":" + std::to_string(okCount) + ",\"requested\":" + std::to_string(list.arr.size()) + "}");
}

void cmdDownload(Session &s, const Args &a, Clock::time_point deadline) {
    if (a.out.empty()) fail(EXIT_USAGE, "usage", "--out <file> is required");
    const std::string tmp = a.out + ".part";
    FILE *f = nullptr;
    long long seq = s.send(CMD_FILE_DOWNLOAD, "{\"path\":" + quote(a.target) + "}", deadline);
    long long written = 0, total = -1;
    std::string md5;
    auto lastProgress = Clock::now();
    auto abort = [&](int code, const std::string &stage, const std::string &msg, int printerCode = 0) {
        if (f) std::fclose(f);
        std::remove(tmp.c_str());
        fail(code, stage, msg, printerCode);
    };
    for (;;) {
        // Each chunk must arrive within the idle window, and the whole transfer within the deadline.
        auto idle = std::min(deadline, Clock::now() + std::chrono::seconds(30));
        Reply r = s.receive(seq, idle);
        if (r.result != R_SUCCESS && r.result != R_CONTINUE) abort(EXIT_REFUSED, "download", printerError(r.result), r.result);
        long long offset = r.body.get("offset") ? r.body.get("offset")->asInt() : written;
        if (const Json *t = r.body.get("total")) total = t->asInt(total);
        if (const Json *m = r.body.get("file_md5")) md5 = m->asString();
        if (total > a.maxBytes) abort(EXIT_IO, "download", "the file is larger than allowed");
        if (!f) {
            f = std::fopen(tmp.c_str(), "wb");
            if (!f) abort(EXIT_IO, "write", "could not create the output file");
        }
        if (offset != written) abort(EXIT_IO, "download", "the printer sent the file out of order");
        if (!r.data.empty() && std::fwrite(r.data.data(), 1, r.data.size(), f) != r.data.size()) abort(EXIT_IO, "write", "could not write the output file");
        written += (long long)r.data.size();
        if (Clock::now() - lastProgress > std::chrono::milliseconds(500)) {
            emit("{\"ok\":true,\"event\":\"progress\",\"bytes\":" + std::to_string(written) + ",\"total\":" + std::to_string(total) + "}");
            lastProgress = Clock::now();
        }
        if (total >= 0 && written >= total) break;
        if (r.result == R_SUCCESS) break;
    }
    if (std::fclose(f) != 0) {
        f = nullptr;
        abort(EXIT_IO, "write", "could not finish writing the output file");
    }
    f = nullptr;
    if (total >= 0 && written != total) abort(EXIT_IO, "download", "the download was incomplete");
    if (std::rename(tmp.c_str(), a.out.c_str()) != 0) abort(EXIT_IO, "write", "could not move the finished file into place");
    emit("{\"ok\":true,\"event\":\"download\",\"bytes\":" + std::to_string(written) + ",\"md5\":" + quote(md5) + "}");
}

Args parseArgs(int argc, char **argv) {
    Args a;
    auto need = [&](int &k) -> std::string {
        if (k + 1 >= argc) fail(EXIT_USAGE, "usage", std::string(argv[k]) + " needs a value");
        return argv[++k];
    };
    for (int k = 1; k < argc; ++k) {
        std::string arg = argv[k];
        if (arg == "--check") a.cmd = "check";
        else if (arg == "--list") a.cmd = "list", a.target = need(k);
        else if (arg == "--thumbnail") a.cmd = "thumbnail", a.target = need(k);
        else if (arg == "--subfile") a.cmd = "subfile", a.target = need(k);
        else if (arg == "--download") a.cmd = "download", a.target = need(k);
        else if (arg == "--batch") a.cmd = "batch", a.target = need(k);
        else if (arg == "--out") a.out = need(k);
        else if (arg == "--storage") a.storage = need(k);
        else if (arg == "--max-bytes") a.maxBytes = std::atoll(need(k).c_str());
        else if (arg == "--help" || arg == "-h") {
            emit("{\"ok\":true,\"usage\":\"--check | --list timelapse|model [--storage S] | --thumbnail PATH --out FILE | --subfile PATH#MEMBER --out FILE | --batch JSONFILE | --download PATH --out FILE\"}");
            quit(0);
        } else fail(EXIT_USAGE, "usage", "unknown option " + arg);
    }
    if (a.cmd.empty()) fail(EXIT_USAGE, "usage", "choose one of --check, --list, --thumbnail, --subfile, --batch or --download");
    if (a.maxBytes <= 0) a.maxBytes = 4LL * 1024 * 1024 * 1024;
    return a;
}

} // namespace

int main(int argc, char **argv) {
    Args args = parseArgs(argc, argv);
    g_debug = envOr("VIBE_PF_DEBUG") == "1";
    long long defaultMs = args.cmd == "download" ? 600000 : args.cmd == "batch" ? 120000 : args.cmd == "check" ? 20000 : 30000;
    auto deadline = Clock::now() + std::chrono::milliseconds(timeoutMs(defaultMs));

    // A watchdog guarantees the process ends even if the plug-in blocks inside a call.
    std::thread([deadline]() {
        std::this_thread::sleep_until(deadline + std::chrono::seconds(5));
        fail(EXIT_TIMEOUT, "watchdog", "the printer did not finish in time");
    }).detach();

    // The plug-in writes to its socket after the printer hangs up; report that instead of dying of SIGPIPE.
    signal(SIGPIPE, SIG_IGN);
    isolateStdout();
    Plugin plug = loadPlugin();
    g_plugin = &plug;
    Session session(plug);
    session.connect(std::min(deadline, Clock::now() + std::chrono::seconds(15)));
    if (args.cmd == "check") cmdCheck(plug.path);
    else if (args.cmd == "list") cmdList(session, args, deadline);
    else if (args.cmd == "thumbnail") cmdThumbnail(session, args, deadline);
    else if (args.cmd == "subfile") cmdSubFile(session, args, args.target, deadline);
    else if (args.cmd == "batch") cmdBatch(session, args, deadline);
    else if (args.cmd == "download") cmdDownload(session, args, deadline);
    session.close();
    quit(0);
}
