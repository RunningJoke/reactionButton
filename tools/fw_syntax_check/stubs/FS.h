// Stub: Arduino FS (File as used by the firmware: SPIFFS read / write / directory walk).
// A small in-memory file system, so host unit tests (pio test -e native) can run ProgramStore. It keeps the
// semantics of arduino-esp32 2.0.x that the firmware depends on: close() drops the handle (the File is false
// afterwards), "w" truncates, "a" appends, a directory walk lists every file below the path.
#pragma once
#include <stdint.h>
#include <stddef.h>
#include <time.h>
#include <map>
#include <memory>
#include <string>
#include <vector>
#include "Arduino.h"

#define FILE_READ "r"
#define FILE_WRITE "w"
#define FILE_APPEND "a"

enum SeekMode { SeekSet = 0, SeekCur = 1, SeekEnd = 2 };

namespace fs {

// path -> content of every file of the host file system
inline std::map<std::string, std::string>& hostFiles() {
    static std::map<std::string, std::string> files;
    return files;
}

struct FileImpl {
    std::string path;
    bool directory = false;
    bool writable = false;
    size_t pos = 0;
    std::vector<std::string> entries;   // directory: paths still to list
};

class File : public Stream {
public:
    File() {}
    explicit File(std::shared_ptr<FileImpl> p) : _p(p) {}

    size_t write(uint8_t c) override { return this->write(&c, 1); }
    size_t write(const uint8_t* buf, size_t size) override {
        if(!_p || !_p->writable || _p->directory) return 0;
        std::string& data = hostFiles()[_p->path];
        if(_p->pos > data.size()) data.resize(_p->pos);
        data.replace(_p->pos, std::min(size, data.size() - _p->pos), (const char*)buf, size);
        _p->pos += size;
        return size;
    }
    using Print::write;
    int available() override {
        if(!_p || _p->directory) return 0;
        const std::string& data = content();
        return _p->pos < data.size() ? (int)(data.size() - _p->pos) : 0;
    }
    int read() override {
        uint8_t c;
        return this->read(&c, 1) == 1 ? c : -1;
    }
    size_t read(uint8_t* buf, size_t size) {
        if(!_p || _p->directory) return 0;
        const std::string& data = content();
        if(_p->pos >= data.size()) return 0;
        size_t n = std::min(size, data.size() - _p->pos);
        memcpy(buf, data.data() + _p->pos, n);
        _p->pos += n;
        return n;
    }
    int peek() override {
        if(!_p || _p->directory || _p->pos >= content().size()) return -1;
        return (uint8_t)content()[_p->pos];
    }
    void flush() override {}
    bool seek(uint32_t pos, SeekMode mode = SeekSet) {
        if(!_p) return false;
        size_t base = mode == SeekSet ? 0 : mode == SeekCur ? _p->pos : content().size();
        _p->pos = base + pos;
        return true;
    }
    size_t position() const { return _p ? _p->pos : 0; }
    size_t size() const { return _p && !_p->directory ? content().size() : 0; }
    // as in arduino-esp32: the handle is dropped, the File is false from now on
    void close() { _p = nullptr; }
    operator bool() const { return _p != nullptr; }
    const char* path() const { return _p ? _p->path.c_str() : nullptr; }
    const char* name() const {
        if(!_p) return nullptr;
        size_t slash = _p->path.rfind('/');
        return _p->path.c_str() + (slash == std::string::npos ? 0 : slash + 1);
    }
    bool isDirectory() { return _p && _p->directory; }
    File openNextFile(const char* mode = FILE_READ) {
        (void)mode;
        if(!_p || !_p->directory || _p->entries.empty()) return File();
        auto next = std::make_shared<FileImpl>();
        next->path = _p->entries.front();
        _p->entries.erase(_p->entries.begin());
        return File(next);
    }
    time_t getLastWrite() { return 0; }

private:
    const std::string& content() const {
        static const std::string empty;
        auto it = hostFiles().find(_p->path);
        return it == hostFiles().end() ? empty : it->second;
    }
    std::shared_ptr<FileImpl> _p;
};

class FS {
public:
    File open(const char* path, const char* mode = FILE_READ, const bool create = false) {
        (void)create;
        std::string p = path;
        auto impl = std::make_shared<FileImpl>();
        impl->path = p;
        std::map<std::string, std::string>& files = hostFiles();
        if(mode[0] == 'r') {
            if(files.count(p)) return File(impl);
            // a directory: every file below it (SPIFFS has no real directories)
            std::string prefix = !p.empty() && p.back() == '/' ? p : p + "/";
            for(const auto& entry : files) {
                if(entry.first.compare(0, prefix.size(), prefix) == 0) impl->entries.push_back(entry.first);
            }
            if(p != "/" && impl->entries.empty()) return File();
            impl->directory = true;
            return File(impl);
        }
        impl->writable = true;
        if(mode[0] == 'w') files[p] = "";
        else files[p];   // "a": create if missing
        impl->pos = files[p].size();
        return File(impl);
    }
    File open(const String& path, const char* mode = FILE_READ, const bool create = false) { return open(path.c_str(), mode, create); }
    bool exists(const char* path) { return hostFiles().count(path) > 0; }
    bool exists(const String& path) { return exists(path.c_str()); }
    bool remove(const char* path) { return hostFiles().erase(path) > 0; }
    bool remove(const String& path) { return remove(path.c_str()); }
    bool rename(const char* from, const char* to) {
        std::map<std::string, std::string>& files = hostFiles();
        auto it = files.find(from);
        if(it == files.end()) return false;
        std::string data = it->second;
        files.erase(it);
        files[to] = data;
        return true;
    }
    bool rename(const String& from, const String& to) { return rename(from.c_str(), to.c_str()); }
    bool mkdir(const char* path) { (void)path; return true; }
    bool rmdir(const char* path) { (void)path; return true; }
};

}  // namespace fs

using fs::File;
using fs::FS;
