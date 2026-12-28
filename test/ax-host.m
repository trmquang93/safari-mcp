// Test host for test/ax-fill.test.mjs: a WKWebView (the engine Safari uses) in a borderless window far off every screen, in an app
// that never activates, so nothing shows and nothing takes focus. Prints "window <id>", then what the page posts. Ends with stdin.
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

@interface Log : NSObject <WKScriptMessageHandler>
@end
@implementation Log
- (void)userContentController:(WKUserContentController *)c didReceiveScriptMessage:(WKScriptMessage *)m {
  printf("%s\n", [m.body description].UTF8String);
  fflush(stdout);
}
@end

int main(int argc, const char **argv) {
  @autoreleasepool {
    NSApplication *app = [NSApplication sharedApplication];
    app.activationPolicy = NSApplicationActivationPolicyAccessory;
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    [config.userContentController addScriptMessageHandler:[Log new] name:@"log"];
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(-20000, -20000, 500, 500) styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
    WKWebView *view = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 500, 500) configuration:config];
    window.contentView = view;
    [window orderBack:nil];
    [view loadHTMLString:[NSString stringWithContentsOfFile:@(argv[1]) encoding:NSUTF8StringEncoding error:NULL] baseURL:[NSURL URLWithString:@"https://fixture.test/"]];
    printf("window %ld\n", (long)window.windowNumber);
    fflush(stdout);
    dispatch_async(dispatch_get_global_queue(0, 0), ^{ while (getchar() != EOF) {} exit(0); });
    [app run];
  }
}
