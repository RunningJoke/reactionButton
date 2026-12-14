// ProgramStore on the in-memory SPIFFS of the host stubs: temp files written in chunks (phone `put`, store
// sync), commit into place (#158).
#include <unity.h>
#include <string.h>
#include <SPIFFS.h>
#include "Store/ProgramStore.h"

static const uint8_t SLOT = 0;

void setUp() {
    fs::hostFiles().clear();
}

void tearDown() {}

static bool write(uint32_t offset, const char* text) {
    return ProgramStore::get().writeTemp(SLOT, offset, (const uint8_t*)text, strlen(text));
}

void test_temp_file_in_several_chunks() {
    const char* text = "{\"name\":\"Chunks\",\"blocks\":[]}";
    TEST_ASSERT_TRUE(write(0, "{\"name\":"));
    TEST_ASSERT_TRUE(write(8, "\"Chunks\","));
    TEST_ASSERT_TRUE(write(17, "\"blocks\":[]}"));

    uint32_t size = 0;
    uint32_t crc = 0;
    TEST_ASSERT_TRUE(ProgramStore::get().tempInfo(SLOT, size, crc));
    TEST_ASSERT_EQUAL_UINT32(strlen(text), size);
    TEST_ASSERT_EQUAL_HEX32(ProgramStore::crc32(0, (const uint8_t*)text, strlen(text)), crc);
    String error;
    TEST_ASSERT_TRUE(ProgramStore::get().tempIsValidJson(SLOT, error));
}

void test_chunk_must_continue_at_the_end() {
    TEST_ASSERT_TRUE(write(0, "0123456789"));
    TEST_ASSERT_FALSE(write(5, "abc"));     // overlaps
    TEST_ASSERT_FALSE(write(11, "abc"));    // gap
    TEST_ASSERT_TRUE(write(10, "abc"));
}

void test_continuation_without_a_started_file_fails() {
    TEST_ASSERT_FALSE(write(4, "abc"));
}

void test_offset_zero_starts_a_new_file() {
    TEST_ASSERT_TRUE(write(0, "first upload"));
    TEST_ASSERT_TRUE(write(0, "new"));
    uint32_t size = 0;
    uint32_t crc = 0;
    TEST_ASSERT_TRUE(ProgramStore::get().tempInfo(SLOT, size, crc));
    TEST_ASSERT_EQUAL_UINT32(3, size);
}

void test_commit_moves_the_temp_file_into_place() {
    TEST_ASSERT_TRUE(write(0, "{\"name\":"));
    TEST_ASSERT_TRUE(write(8, "\"X\"}"));
    ProgramStore::Commit commit;
    commit.files.push_back({SLOT, "/prog/x.json"});
    TEST_ASSERT_TRUE(ProgramStore::get().commit(commit));
    ProgramStore::FileInfo info;
    TEST_ASSERT_TRUE(ProgramStore::get().fileInfo("/prog/x.json", info));
    TEST_ASSERT_EQUAL_UINT32(12, info.size);
    TEST_ASSERT_FALSE(SPIFFS.exists("/t/0"));
}

int main(int, char**) {
    UNITY_BEGIN();
    RUN_TEST(test_temp_file_in_several_chunks);
    RUN_TEST(test_chunk_must_continue_at_the_end);
    RUN_TEST(test_continuation_without_a_started_file_fails);
    RUN_TEST(test_offset_zero_starts_a_new_file);
    RUN_TEST(test_commit_moves_the_temp_file_into_place);
    return UNITY_END();
}
