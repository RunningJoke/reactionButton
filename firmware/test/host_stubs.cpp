// Host definitions of the ESP-IDF / Arduino objects and functions declared in tools/fw_syntax_check/stubs:
// logging, the ROM CRC32 and the in-memory SPIFFS.
#include <stdio.h>
#include <stdarg.h>
#include "esp_log.h"
#include "esp_rom_crc.h"
#include "SPIFFS.h"
#include "esp_system.h"

extern "C" void esp_log_write(esp_log_level_t, const char*, const char*, ...) {
}

// CRC-32 (IEEE, reflected) as esp_rom_crc32_le: crc in and out not inverted by the caller
extern "C" uint32_t esp_rom_crc32_le(uint32_t crc, uint8_t const* buf, uint32_t len) {
    crc = ~crc;
    for(uint32_t i = 0; i < len; i++) {
        crc ^= buf[i];
        for(int bit = 0; bit < 8; bit++) {
            crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
        }
    }
    return ~crc;
}

SPIFFSFS SPIFFS;

extern "C" uint32_t esp_random(void) {
    return 4;   // chosen by fair dice roll: tests need no real randomness
}
