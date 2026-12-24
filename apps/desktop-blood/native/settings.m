#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

// Keep native entry and file panels on the window's event thread. Blood owns
// all preference data and decides when a change is saved.
uint64_t loom_settings_prompt(uint64_t kind, const uint8_t *seed, size_t seedLength,
                              uint8_t *out, size_t capacity) {
    @autoreleasepool {
        NSString *value;
        if (kind == 2 || kind == 3) {
            NSSavePanel *panel = kind == 2 ? NSSavePanel.savePanel : NSOpenPanel.openPanel;
            panel.allowedContentTypes = @[UTTypeJSON];
            if (kind == 2) {
                panel.nameFieldStringValue = @"LoomTV profiles.json";
                panel.message = @"The backup includes local folder paths and watch history for every profile.";
                panel.prompt = @"Export";
            } else {
                panel.message = @"Choose a LoomTV profiles backup you trust.";
                panel.prompt = @"Choose";
            }
            if ([panel runModal] != NSModalResponseOK || !panel.URL.isFileURL) return 0;
            value = panel.URL.path;
        } else {
            NSAlert *dialog = [NSAlert new];
            NSString *subject = kind == 0 ? @"profile" : @"list";
            dialog.messageText = [NSString stringWithFormat:@"%@ %@", seedLength ? @"Rename" : @"New", subject];
            dialog.informativeText = @"Choose a name up to 40 characters long.";
            NSTextField *field = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 310, 26)];
            if (seedLength) field.stringValue = [[NSString alloc] initWithBytes:seed length:seedLength encoding:NSUTF8StringEncoding] ?: @"";
            dialog.accessoryView = field;
            [dialog addButtonWithTitle:seedLength ? @"Rename" : @"Create"];
            [dialog addButtonWithTitle:@"Cancel"];
            dialog.window.initialFirstResponder = field;
            if ([dialog runModal] != NSAlertFirstButtonReturn) return 0;
            value = [field.stringValue stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
            if ([value rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound ||
                value.length > 40) {
                NSAlert *warning = [NSAlert new];
                warning.messageText = @"Use a single line of up to 40 characters.";
                [warning runModal];
                return 0;
            }
        }
        NSData *bytes = [value dataUsingEncoding:NSUTF8StringEncoding];
        if (bytes.length == 0 || bytes.length > capacity) return 0;
        memcpy(out, bytes.bytes, bytes.length);
        return bytes.length;
    }
}

uint64_t loom_settings_confirm(const uint8_t *title, size_t titleLength,
                               const uint8_t *message, size_t messageLength) {
    @autoreleasepool {
        NSAlert *alert = [NSAlert new];
        alert.messageText = [[NSString alloc] initWithBytes:title length:titleLength encoding:NSUTF8StringEncoding];
        alert.informativeText = [[NSString alloc] initWithBytes:message length:messageLength encoding:NSUTF8StringEncoding];
        [alert addButtonWithTitle:@"Cancel"];
        [alert addButtonWithTitle:@"Continue"].hasDestructiveAction = YES;
        return [alert runModal] == NSAlertSecondButtonReturn;
    }
}
