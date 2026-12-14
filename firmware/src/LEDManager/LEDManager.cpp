#include "LEDManager.h"

using Protocol::EffectDesc;
using Protocol::EffectId;

namespace {
    // holds the LED output mutex for one call (recursive: effect and static calls nest)
    struct OutputGuard {
        SemaphoreHandle_t mutex;
        explicit OutputGuard(SemaphoreHandle_t m) : mutex(m) { xSemaphoreTakeRecursive(mutex, portMAX_DELAY); }
        ~OutputGuard() { xSemaphoreGiveRecursive(mutex); }
    };
}

LEDManager* LEDManager::manager = nullptr;

LEDManager* LEDManager::getManager() {
    if(LEDManager::manager == nullptr) {
        ESP_LOGI("LEDMANAGER", "Initializing LED manager");
        LEDManager::manager = new LEDManager(LED_PIN);
    }
    return LEDManager::manager;
}

LEDManager::LEDManager(uint8_t neoPixelPin)
{
    this->pOffConfiguration = new ColorSet{0,0,0};
    this->neoPixelPin = neoPixelPin;

    this->pixelManager = new Adafruit_NeoPixel(NEOPIXEL_SIZE, neoPixelPin, NEO_GRB + NEO_KHZ800);
    this->pixelManager->begin();

    for(uint8_t i = 0; i < NEOPIXEL_SIZE; i++) {
        this->shown[i] = 0xFFFFFFFF;        // differs from every colour: the first present() shows
    }

    this->outputMutex = xSemaphoreCreateRecursiveMutex();
    esp_timer_create_args_t timerArgs = {};
    timerArgs.callback = &LEDManager::onStartTimer;
    timerArgs.arg = this;
    timerArgs.dispatch_method = ESP_TIMER_TASK;     // a task, not an ISR: the LED driver may block
    timerArgs.name = "ledStart";
    esp_timer_create(&timerArgs, &this->startTimer);
}

uint32_t LEDManager::scaled(const ColorSet& color, uint8_t level) const
{
    uint32_t s = (uint32_t)level * this->cap;      // 0 .. 255*255
    return Adafruit_NeoPixel::Color(
        (uint8_t)((color.red * s + 32512) / 65025),
        (uint8_t)((color.green * s + 32512) / 65025),
        (uint8_t)((color.blue * s + 32512) / 65025));
}

// Sends the buffer to the LEDs, but only when it differs from what was sent last (#21). The driver
// needs ~0.6 ms per show() for 18 LEDs, and most loop passes change nothing.
void LEDManager::present()
{
    for(uint8_t i = 0; i < NEOPIXEL_SIZE; i++) {
        if(this->pixelManager->getPixelColor(i) != this->shown[i]) {
            this->pixelManager->show();
            for(uint8_t k = 0; k < NEOPIXEL_SIZE; k++) {
                this->shown[k] = this->pixelManager->getPixelColor(k);
            }
            return;
        }
    }
}

bool LEDManager::colorOf(uint8_t colorId, ColorSet& out)
{
    switch(colorId) {
        case 0: out = ColorSet{255, 0, 0}; return true;
        case 1: out = ColorSet{0, 255, 0}; return true;
        case 2: out = ColorSet{0, 0, 255}; return true;
        case 3: out = ColorSet{255, 255, 0}; return true;
        case 4: out = ColorSet{255, 0, 255}; return true;
        case 5: out = ColorSet{0, 255, 255}; return true;
        case 6: out = ColorSet{255, 255, 255}; return true;
        case 7: out = *ORANGE; return true;
        case 8: out = *VIOLET; return true;
        case 9: out = *AMBER; return true;
        case 10: out = *CREAM; return true;
        case 255: out = ColorSet{0, 0, 0}; return true;
    }
    return false;
}

void LEDManager::setLEDColors(uint8_t colorId)
{
    this->stopEffect();
    switch(colorId) {
        case 0: this->setLEDColors(RED); break;
        case 1: this->setLEDColors(GREEN); break;
        case 2: this->setLEDColors(BLUE); break;
        case 3: this->setLEDColors(YELLOW); break;
        case 4: this->setLEDColors(MAGENTA); break;
        case 5: this->setLEDColors(CYAN); break;
        case 6: this->setLEDColors(WHITE); break;
        case 7: this->setLEDColors(ORANGE); break;
        case 8: this->setLEDColors(VIOLET); break;
        case 9: this->setLEDColors(AMBER); break;
        case 10: this->setLEDColors(CREAM); break;
        case 255: this->setLEDColors(BLACK); break;
    }
}

void LEDManager::setLEDColors(ColorSet* pNewColorSet)
{
    OutputGuard guard(this->outputMutex);
    this->stopEffect();
    this->pCurrentColorConfiguration = pNewColorSet;

    uint32_t color = this->scaled(*pNewColorSet, 255);
    for(int i=0; i<NEOPIXEL_SIZE; i++) {
         this->pixelManager->setPixelColor(i, color);
    }
    this->present();
}

void LEDManager::setLEDColors(uint8_t index, ColorSet* pNewColorSet)
{
    OutputGuard guard(this->outputMutex);
    this->stopEffect();
    if(index < NEOPIXEL_SIZE) {
        this->pixelManager->setPixelColor(index, this->scaled(*pNewColorSet, 255));
        this->present();
    }
}

void LEDManager::setLEDColors(LEDPattern* pattern)
{
    OutputGuard guard(this->outputMutex);
    this->stopEffect();
    if(pattern->animation != nullptr) {
        pattern->animation->animate(millis());
    }

    for(int i=0; i<NEOPIXEL_SIZE; i++) {
        uint8_t paletteId = pattern->ids->getPaletteID(i);
        this->pixelManager->setPixelColor(i, this->scaled(*pattern->palette[paletteId], 255));
    }
    this->present();
}

void LEDManager::setSegment(uint8_t first, uint8_t count, uint8_t colorId, uint8_t restId)
{
    OutputGuard guard(this->outputMutex);
    this->stopEffect();
    ColorSet on = {0, 0, 0};
    ColorSet rest = {0, 0, 0};
    LEDManager::colorOf(colorId, on);
    LEDManager::colorOf(restId, rest);
    for(uint8_t i = 0; i < NEOPIXEL_SIZE; i++) {
        uint8_t step = (i + NEOPIXEL_SIZE - first) % NEOPIXEL_SIZE;     // LEDs from the segment start
        this->pixelManager->setPixelColor(i, this->scaled(step < count ? on : rest, 255));
    }
    this->present();
}

void LEDManager::turnOff()
{
    this->setLEDColors(this->pOffConfiguration);
}

// ---------------------------------------------------------------- effect player

namespace {
    // Indexed by EffectId
    const char* const EFFECT_NAMES[] = {
        "none", "solid", "fill", "drain", "dim", "colorShift", "trafficLight", "blink", "pulse", "spin", "level"
    };
    static_assert(sizeof(EFFECT_NAMES) / sizeof(EFFECT_NAMES[0]) == (size_t)EffectId::COUNT_,
                  "one name per effect");

    // LED of the k-th step around the ring, starting at LED 0
    inline uint8_t ringPos(uint8_t k, bool reverse) {
        k %= NEOPIXEL_SIZE;
        return reverse ? (uint8_t)((NEOPIXEL_SIZE - k) % NEOPIXEL_SIZE) : k;
    }

    // first n steps "on", the rest "off"
    void bar(uint32_t* out, uint8_t n, uint32_t on, uint32_t off, bool reverse) {
        for(uint8_t k = 0; k < NEOPIXEL_SIZE; k++) {
            out[ringPos(k, reverse)] = k < n ? on : off;
        }
    }

    void fillAll(uint32_t* out, uint32_t color) {
        for(uint8_t i = 0; i < NEOPIXEL_SIZE; i++) {
            out[i] = color;
        }
    }
}

const char* LEDManager::effectName(EffectId id)
{
    return (uint8_t)id < (uint8_t)EffectId::COUNT_ ? EFFECT_NAMES[(uint8_t)id] : nullptr;
}

EffectId LEDManager::effectFromName(const char* name)
{
    for(uint8_t i = 0; i < (uint8_t)EffectId::COUNT_; i++) {
        if(strcmp(EFFECT_NAMES[i], name) == 0) {
            return (EffectId)i;
        }
    }
    return EffectId::COUNT_;
}

bool LEDManager::playEffect(const EffectDesc& effect, int64_t startUs, uint32_t ledMask)
{
    if((uint8_t)effect.effect >= (uint8_t)EffectId::COUNT_) {
        return false;
    }
    if(effect.effect == EffectId::NONE) {
        this->turnOff();
        return true;
    }

    OutputGuard guard(this->outputMutex);
    this->effect = effect;
    this->mode = Mode::EFFECT;
    this->ledMask = ledMask & ALL_LEDS;
    this->startPlayer(startUs);
    return true;
}

void LEDManager::playPattern(SystemPattern::Id id, const SystemPattern::Args& args, int64_t startUs)
{
    if(id == SystemPattern::Id::NONE || (uint8_t)id >= (uint8_t)SystemPattern::Id::COUNT_) {
        this->turnOff();
        return;
    }
    OutputGuard guard(this->outputMutex);
    for(uint8_t i = 0; i < NEOPIXEL_SIZE; i++) {
        this->snapshot[i] = this->pixelManager->getPixelColor(i);
    }
    this->pattern = id;
    this->patternArgs = args;
    this->mode = Mode::PATTERN;
    this->ledMask = ALL_LEDS;
    this->startPlayer(startUs);
}

void LEDManager::setPatternPercent(uint8_t percent)
{
    OutputGuard guard(this->outputMutex);
    if(this->mode == Mode::PATTERN && this->pattern == SystemPattern::Id::UPDATE) {
        this->patternArgs.percent = percent;
        this->serviceEffect(true);
        this->updateStreamUs = esp_timer_get_time();
    }
}

void LEDManager::startPlayer(int64_t startUs)
{
    int64_t now = esp_timer_get_time();
    this->effectStart = startUs == 0 ? now : startUs;
    this->lastFrameUs = INT64_MIN / 2;                  // first frame is never throttled
    memset(this->frame, 0xFF, sizeof(this->frame));     // differs from every real frame (24 bit colours)
    this->effectState = EffectState::RUNNING;
    if(now >= this->effectStart) {
        this->renderEffect(now);
    } else {
        // the first frame is drawn by the timer at the start time, not by the next loop pass
        esp_timer_stop(this->startTimer);               // not running: error, ignored
        esp_timer_start_once(this->startTimer, (uint64_t)(this->effectStart - now));
    }
}

uint32_t LEDManager::playingDurationMs() const
{
    return this->mode == Mode::PATTERN ? SystemPattern::durationMs(this->pattern, this->patternArgs)
                                       : this->effect.durationMs;
}

void LEDManager::onStartTimer(void* arg)
{
    static_cast<LEDManager*>(arg)->serviceEffect();
}

void LEDManager::serviceEffect(bool updateFrame)
{
    OutputGuard guard(this->outputMutex);
    if(this->effectState != EffectState::RUNNING) {
        return;     // stopped (or finished) since the timer was armed
    }
    int64_t now = esp_timer_get_time();
    // while chunks arrive, frames are drawn only between request and response (setPatternPercent): a frame sent
    // while bytes arrive flickers. Without chunks (an upload that stalled) the ring goes on by itself
    if(!updateFrame && this->mode == Mode::PATTERN && this->pattern == SystemPattern::Id::UPDATE
       && now - this->updateStreamUs < UPDATE_STREAM_US) {
        return;
    }
    if(now < this->effectStart) {
        return;     // not started yet
    }
    // frame rate limit, except for the end frame (a countdown ends on time)
    uint32_t durationMs = this->playingDurationMs();
    bool ended = durationMs != 0 && now - this->effectStart >= (int64_t)durationMs * 1000;
    int64_t minFrameUs = this->mode == Mode::PATTERN && this->pattern == SystemPattern::Id::UPDATE ? UPDATE_FRAME_US
                                                                                                    : MIN_FRAME_US;
    if(!ended && now - this->lastFrameUs < minFrameUs) {
        return;
    }
    this->renderEffect(now);
}

bool LEDManager::renderPattern(uint32_t elapsedMs, uint32_t* next)
{
    SystemPattern::Pixel pixels[SystemPattern::LEDS];
    bool ended = SystemPattern::render(this->pattern, this->patternArgs, elapsedMs, pixels);
    for(uint8_t i = 0; i < NEOPIXEL_SIZE; i++) {
        const SystemPattern::Pixel& p = pixels[i];
        // gamma 2: levels are perceived brightness, so dim breathing does not jump at the low end
        uint32_t level = p.level == 0 ? 0 : ((uint32_t)p.level * p.level + 254) / 255;
        uint32_t s = this->snapshot[i];
        if(!p.snapshot || s == 0) {
            next[i] = this->scaled(p.color, (uint8_t)(level * SystemPattern::SYSTEM_LEVEL / 255));
        } else {
            next[i] = Adafruit_NeoPixel::Color((uint8_t)(((s >> 16) & 0xFF) * level / 255),
                                               (uint8_t)(((s >> 8) & 0xFF) * level / 255),
                                               (uint8_t)((s & 0xFF) * level / 255));
        }
    }
    return ended;
}

void LEDManager::renderEffect(int64_t nowUs)
{
    const EffectDesc& e = this->effect;
    const bool reverse = (e.flags & Protocol::EFFECT_FLAG_REVERSE) != 0;

    int64_t elapsedUs = nowUs - this->effectStart;
    if(elapsedUs < 0) {
        elapsedUs = 0;
    }
    uint32_t elapsedMs = elapsedUs / 1000 > (int64_t)UINT32_MAX ? UINT32_MAX : (uint32_t)(elapsedUs / 1000);
    uint32_t period = e.periodMs != 0 ? e.periodMs : 1000;

    bool timed = false;         // ends after durationMs in its end frame
    bool still = false;         // never changes (solid, level)
    switch(e.effect) {
        case EffectId::FILL:
        case EffectId::DRAIN:
        case EffectId::DIM:
        case EffectId::COLOR_SHIFT:
        case EffectId::TRAFFIC_LIGHT:
            timed = true;
            break;
        case EffectId::SOLID:
        case EffectId::LEVEL:
            still = true;
            break;
        default:
            break;
    }
    // periodic effects (blink, pulse, spin) end only with a durationMs
    bool finished = timed ? elapsedMs >= e.durationMs : (!still && e.durationMs != 0 && elapsedMs >= e.durationMs);
    // progress of a timed effect, 0 .. 1024
    uint32_t progress = !timed || finished ? 1024 : (uint32_t)((uint64_t)elapsedMs * 1024 / e.durationMs);

    ColorSet c1 = {0, 0, 0};        // unknown colour indices stay dark
    ColorSet c2 = {0, 0, 0};
    LEDManager::colorOf(e.color, c1);
    LEDManager::colorOf(e.color2, c2);
    const uint32_t on = this->scaled(c1, e.brightness);
    const uint32_t off = this->scaled(c2, e.brightness);

    uint32_t next[NEOPIXEL_SIZE];
    if(this->mode == Mode::PATTERN) {
        still = false;      // the effect fields above belong to the last effect, not to the pattern
        finished = this->renderPattern(elapsedMs, next);
    } else if(finished && (e.flags & Protocol::EFFECT_FLAG_END_OFF) != 0) {
        fillAll(next, 0);
    } else {
        switch(e.effect) {
            case EffectId::FILL:
            {
                uint8_t n = finished ? NEOPIXEL_SIZE : (uint8_t)((uint64_t)elapsedMs * NEOPIXEL_SIZE / e.durationMs);
                bar(next, n, on, off, reverse);
                break;
            }
            case EffectId::DRAIN:
            {
                // the last LED goes out exactly at the end
                uint8_t n = finished ? 0 : (uint8_t)(((uint64_t)(e.durationMs - elapsedMs) * NEOPIXEL_SIZE
                                                      + e.durationMs - 1) / e.durationMs);
                bar(next, n, on, off, reverse);
                break;
            }
            case EffectId::DIM:
            {
                int32_t level = (int32_t)e.param + (((int32_t)e.brightness - (int32_t)e.param) * (int32_t)progress) / 1024;
                fillAll(next, this->scaled(c1, (uint8_t)level));
                break;
            }
            case EffectId::COLOR_SHIFT:
            {
                int32_t p = (int32_t)progress;
                ColorSet mix = {
                    (uint8_t)(c1.red + ((int32_t)c2.red - c1.red) * p / 1024),
                    (uint8_t)(c1.green + ((int32_t)c2.green - c1.green) * p / 1024),
                    (uint8_t)(c1.blue + ((int32_t)c2.blue - c1.blue) * p / 1024)
                };
                fillAll(next, this->scaled(mix, e.brightness));
                break;
            }
            case EffectId::TRAFFIC_LIGHT:
            {
                // thirds, or the switch points of yellowAtMs / redAtMs (EFFECT_FLAG_THRESHOLDS)
                uint8_t phase = finished ? 2 : Protocol::trafficLightPhase(e, elapsedMs);
                ColorSet light = {0, 0, 0};
                LEDManager::colorOf(phase == 0 ? Protocol::Color::GREEN
                                    : phase == 1 ? Protocol::Color::YELLOW : Protocol::Color::RED, light);
                fillAll(next, this->scaled(light, e.brightness));
                break;
            }
            case EffectId::BLINK:
                fillAll(next, finished || elapsedMs % period < period / 2 ? on : off);
                break;

            case EffectId::PULSE:
            {
                if(finished) {
                    fillAll(next, on);
                    break;
                }
                // bright -> dark -> bright, eased (squared triangle)
                uint32_t phase = (uint32_t)((uint64_t)(elapsedMs % period) * 1024 / period);
                uint32_t tri = phase < 512 ? 1024 - 2 * phase : 2 * phase - 1024;
                uint32_t eased = (tri * tri) >> 10;
                fillAll(next, this->scaled(c1, (uint8_t)((e.brightness * eased) >> 10)));
                break;
            }
            case EffectId::SPIN:
            {
                if(finished) {
                    fillAll(next, on);
                    break;
                }
                uint8_t segment = e.param == 0 ? 3 : (e.param > NEOPIXEL_SIZE ? NEOPIXEL_SIZE : e.param);
                uint8_t head = (uint8_t)((uint64_t)(elapsedMs % period) * NEOPIXEL_SIZE / period);
                fillAll(next, off);
                for(uint8_t k = 0; k < segment; k++) {
                    next[ringPos(head + k, reverse)] = on;
                }
                break;
            }
            case EffectId::LEVEL:
            {
                uint32_t percent = e.param > 100 ? 100 : e.param;
                bar(next, (uint8_t)((percent * NEOPIXEL_SIZE + 50) / 100), on, off, reverse);
                break;
            }
            case EffectId::SOLID:
            default:
                fillAll(next, on);
                break;
        }
    }

    if(this->ledMask != ALL_LEDS) {
        for(uint8_t i = 0; i < NEOPIXEL_SIZE; i++) {
            if((this->ledMask & (1UL << i)) == 0) {
                next[i] = this->pixelManager->getPixelColor(i);     // not part of the effect: unchanged
            }
        }
    }

    if(memcmp(next, this->frame, sizeof(next)) != 0) {
        memcpy(this->frame, next, sizeof(next));
        for(uint8_t i = 0; i < NEOPIXEL_SIZE; i++) {
            this->pixelManager->setPixelColor(i, next[i]);
        }
        this->present();
        this->lastFrameUs = nowUs;
    }

    if(still || finished) {
        this->effectState = EffectState::HOLD;      // nothing changes any more
    }
}
