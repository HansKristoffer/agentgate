// Linux has no menu bar item, window restoring or appearance setting the app could ask for in C. See native.blood.
#include <stdint.h>
#include <stddef.h>

uint32_t agentgate_dark(void);
uint32_t agentgate_visible(void);
void agentgate_opened(void);
void agentgate_activate(const uint8_t *bundle, size_t len);
void agentgate_show(void);
uint32_t agentgate_reduced_motion(void);
void agentgate_tray(const uint8_t *title, size_t title_len, const uint8_t *items, size_t items_len);
void agentgate_tray_close(void);
int64_t agentgate_tray_take(void);

uint32_t agentgate_dark(void) { return 2; }
uint32_t agentgate_visible(void) { return 1; }
void agentgate_opened(void) {}
void agentgate_activate(const uint8_t *bundle, size_t len) { (void)bundle; (void)len; }
void agentgate_show(void) {}
uint32_t agentgate_reduced_motion(void) { return 0; }
void agentgate_tray(const uint8_t *title, size_t title_len, const uint8_t *items, size_t items_len) { (void)title; (void)title_len; (void)items; (void)items_len; }
void agentgate_tray_close(void) {}
int64_t agentgate_tray_take(void) { return -1; }
