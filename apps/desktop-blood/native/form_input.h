#import <AppKit/AppKit.h>

// Consult only this process's existing key window. Never create or activate
// an application to satisfy a prompt (including in headless test processes).
static inline BOOL LoomCanPresentForm(void) {
    if (!NSThread.isMainThread || !NSApp.isActive) return NO;
    NSWindow *owner = NSApp.keyWindow;
    return owner.isKeyWindow && owner.isVisible && !owner.isMiniaturized;
}

@interface LoomFormField : NSTextField
@end

void LoomConfigureEditor(NSTextView *editor);
BOOL LoomHandleEditCommand(NSTextView *editor, NSEvent *event);
