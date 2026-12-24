// The parts of macOS the app needs that Blood's ui and ui.desktop do not cover. See native.blood for what each is for.
// Every function runs on the main thread, where the app's own loop runs.
#import <AppKit/AppKit.h>
#include <stdint.h>
#include <stddef.h>

static NSString *text_of(const uint8_t *bytes, size_t len) {
    return [[NSString alloc] initWithBytes:bytes length:len encoding:NSUTF8StringEncoding] ?: @"";
}
static NSWindow *main_window(void) {
    for (NSWindow *w in NSApp.windows) {
        if ([w.title isEqualToString:@"Agentgate"]) return w;
    }
    return nil;
}

uint32_t agentgate_dark(void) {
    @autoreleasepool {
        // The app's own, which follows the system; ui gives only its windows one of theirs. Asked before the first window.
        NSAppearance *a = NSApplication.sharedApplication.effectiveAppearance;
        return [[a bestMatchFromAppearancesWithNames:@[ NSAppearanceNameAqua, NSAppearanceNameDarkAqua ]] isEqualToString:NSAppearanceNameDarkAqua] ? 1 : 0;
    }
}

uint32_t agentgate_visible(void) {
    @autoreleasepool {
        NSWindow *w = main_window();
        return !w || (w.occlusionState & NSWindowOcclusionStateVisible) != 0;
    }
}

uint32_t agentgate_reduced_motion(void) { return NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion ? 1 : 0; }

void agentgate_opened(void) {
    @autoreleasepool {
        NSWindow *w = main_window();
        [w setFrameUsingName:@"main"];
        [w setFrameAutosaveName:@"main"];
    }
}

void agentgate_activate(const uint8_t *bundle, size_t len) {
    @autoreleasepool {
        pid_t own = NSProcessInfo.processInfo.processIdentifier;
        for (NSRunningApplication *app in [NSRunningApplication runningApplicationsWithBundleIdentifier:text_of(bundle, len)]) {
            if (app.processIdentifier != own) [app activateWithOptions:NSApplicationActivateAllWindows];
        }
    }
}

void agentgate_show(void) {
    @autoreleasepool {
        NSWindow *w = main_window();
        if (w.miniaturized) [w deminiaturize:nil];
        [w makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
    }
}

@interface AgentgateTray : NSObject
@property(strong) NSStatusItem *item;
@property int64_t chosen;
@end
@implementation AgentgateTray
- (void)choose:(NSMenuItem *)sender {
    self.chosen = sender.tag;
    // Ends the app loop's wait, so the choice is taken at once.
    NSEvent *wake = [NSEvent otherEventWithType:NSEventTypeApplicationDefined location:NSZeroPoint modifierFlags:0 timestamp:0 windowNumber:0 context:nil subtype:0 data1:0 data2:0];
    [NSApp postEvent:wake atStart:NO];
}
@end
static AgentgateTray *tray;

void agentgate_tray(const uint8_t *title, size_t title_len, const uint8_t *items, size_t items_len) {
    @autoreleasepool {
        if (!tray) {
            tray = [AgentgateTray new];
            tray.chosen = -1;
        }
        if (!tray.item) {
            tray.item = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
            tray.item.button.toolTip = @"Agentgate: Claude Desktop";
        }
        tray.item.button.title = text_of(title, title_len);
        NSMenu *menu = [NSMenu new];
        menu.autoenablesItems = NO;
        NSInteger index = 0;
        // Each line is whether it is enabled, whether it is checked, and its text.
        for (NSString *line in [text_of(items, items_len) componentsSeparatedByString:@"\n"]) {
            NSString *label = line.length > 2 ? [line substringFromIndex:2] : @"";
            if (label.length == 0) {
                [menu addItem:NSMenuItem.separatorItem];
            } else {
                NSMenuItem *entry = [[NSMenuItem alloc] initWithTitle:label action:@selector(choose:) keyEquivalent:@""];
                entry.target = tray;
                entry.tag = index;
                entry.enabled = [line characterAtIndex:0] == '1';
                entry.state = [line characterAtIndex:1] == '1' ? NSControlStateValueOn : NSControlStateValueOff;
                [menu addItem:entry];
            }
            index++;
        }
        tray.item.menu = menu;
    }
}

void agentgate_tray_close(void) {
    @autoreleasepool {
        if (tray.item) [NSStatusBar.systemStatusBar removeStatusItem:tray.item];
        tray.item = nil;
    }
}

int64_t agentgate_tray_take(void) {
    if (!tray) return -1;
    int64_t chosen = tray.chosen;
    tray.chosen = -1;
    return chosen;
}
