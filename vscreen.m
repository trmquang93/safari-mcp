// The two things safari-mcp needs from macOS that only native code can do. Compiled on first use (agent-window.mjs).
//   vscreen screen <width> <height> <leaseFile> <graceSeconds>
//     creates a virtual display, prints {"display_id",x,y,width,height} and keeps it while this process lives.
//     It exits by itself once <leaseFile> is gone or has not been touched for <graceSeconds>.
//   vscreen keys <safariPid> <windowId> <keycode[:shift,option]>...
//     types into that window alone, without activating Safari or raising anything. Exit 2 = nothing was sent.
// CGVirtualDisplay, SLPSPostEventRecordTo and _AXUIElementGetWindow are private macOS API.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <sys/stat.h>

@interface CGVirtualDisplayMode : NSObject
- (instancetype)initWithWidth:(NSUInteger)width height:(NSUInteger)height refreshRate:(CGFloat)refreshRate;
@end
@interface CGVirtualDisplaySettings : NSObject
@property(nonatomic) unsigned int hiDPI;
@property(nonatomic, strong) NSArray *modes;
@end
@interface CGVirtualDisplayDescriptor : NSObject
@property(nonatomic) unsigned int vendorID, productID, serialNum, maxPixelsWide, maxPixelsHigh;
@property(nonatomic, copy) NSString *name;
@property(nonatomic) CGSize sizeInMillimeters;
@property(nonatomic, strong) dispatch_queue_t queue;
@end
@interface CGVirtualDisplay : NSObject
@property(nonatomic, readonly) CGDirectDisplayID displayID;
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@end

extern CGError SLPSPostEventRecordTo(ProcessSerialNumber *psn, uint8_t *bytes);
extern AXError _AXUIElementGetWindow(AXUIElementRef element, CGWindowID *windowID);

static int fail(const char *why) { fprintf(stderr, "%s\n", why); return 2; }

static int screen(int width, int height, const char *lease, double grace) {
  CGVirtualDisplayDescriptor *d = [CGVirtualDisplayDescriptor new];
  d.queue = dispatch_get_main_queue();
  d.name = @"safari-mcp";
  d.vendorID = 0x5afa;
  d.productID = 0x0001;
  unsigned int serial = 1; // one per lease file, so that two screens can exist and macOS keeps one arrangement for each
  for (const char *c = lease; *c; c++) serial = serial * 31 + (unsigned char)*c;
  d.serialNum = serial;
  d.maxPixelsWide = width;
  d.maxPixelsHigh = height;
  d.sizeInMillimeters = CGSizeMake(width * 0.25, height * 0.25);
  CGDirectDisplayID main = CGMainDisplayID();
  CGVirtualDisplay *display = [[CGVirtualDisplay alloc] initWithDescriptor:d];
  if (!display) return fail("macOS did not create a virtual display");
  CGVirtualDisplaySettings *s = [CGVirtualDisplaySettings new];
  s.modes = @[ [[CGVirtualDisplayMode alloc] initWithWidth:width height:height refreshRate:60] ];
  if (![display applySettings:s]) return fail("macOS refused the virtual display's mode");
  CGDirectDisplayID id = display.displayID;
  // Off the bottom-right corner of the user's screens: it touches by a corner only, so the pointer does not wander into it.
  [NSThread sleepForTimeInterval:0.5];
  CGDisplayConfigRef config;
  if (CGBeginDisplayConfiguration(&config) == kCGErrorSuccess) {
    CGDirectDisplayID ids[16];
    uint32_t n = 0;
    CGGetActiveDisplayList(16, ids, &n);
    CGRect m = CGDisplayBounds(main);
    for (uint32_t i = 0; i < n; i++) {
      CGRect r = CGDisplayBounds(ids[i]);
      if (ids[i] != id && CGRectGetMaxX(r) + CGRectGetMaxY(r) > CGRectGetMaxX(m) + CGRectGetMaxY(m)) m = r;
    }
    CGConfigureDisplayOrigin(config, id, (int32_t)CGRectGetMaxX(m), (int32_t)CGRectGetMaxY(m));
    CGCompleteDisplayConfiguration(config, kCGConfigureForAppOnly);
  }
  [NSThread sleepForTimeInterval:0.5];
  CGRect b = CGDisplayBounds(id);
  if (CGRectIsEmpty(b) || CGDisplayIsInMirrorSet(id) || CGMainDisplayID() != main) return fail("the virtual display did not come up as a separate second screen");
  printf("{\"display_id\":%u,\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d}\n", id, (int)b.origin.x, (int)b.origin.y, (int)b.size.width, (int)b.size.height);
  fflush(stdout);
  signal(SIGPIPE, SIG_IGN);
  for (;;) {
    @autoreleasepool { [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:2]]; }
    struct stat st;
    if (stat(lease, &st) != 0 || [NSDate date].timeIntervalSince1970 - st.st_mtimespec.tv_sec > grace) break;
  }
  (void)display;
  return 0;
}

static CGWindowID focusedWindow(pid_t pid) {
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  CFTypeRef window = NULL;
  CGWindowID id = 0;
  if (AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute, &window) == kAXErrorSuccess && window) {
    _AXUIElementGetWindow((AXUIElementRef)window, &id);
    CFRelease(window);
  }
  CFRelease(app);
  return id;
}

static void post(ProcessSerialNumber *psn, CGWindowID window, uint8_t kind, uint8_t focus) {
  uint8_t record[0xf8] = {0};
  record[0x04] = 0xf8;
  record[0x08] = kind;
  if (kind == 0x0d) record[0x8a] = focus;
  else {
    record[0x3a] = 0x10;
    memset(record + 0x20, 0xff, 0x10);
  }
  memcpy(record + 0x3c, &window, sizeof window);
  SLPSPostEventRecordTo(psn, record);
}
/** Makes `to` its application's key window instead of `from`: no activation, no change of window order. */
static void makeKey(ProcessSerialNumber *psn, CGWindowID from, CGWindowID to) {
  if (from) {
    post(psn, from, 0x0d, 0x02); // loses focus
    usleep(100000);              // without a pause here the app keeps its old key window
  }
  post(psn, to, 0x0d, 0x01);
  usleep(50000);
  post(psn, to, 0x01, 0);
  post(psn, to, 0x02, 0);
}

static int keys(pid_t pid, CGWindowID window, int count, const char **specs) {
  if (!AXIsProcessTrusted() || !CGPreflightPostEventAccess()) return fail("no Accessibility permission for the app that runs this server");
  ProcessSerialNumber psn;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  if (GetProcessForPID(pid, &psn) != noErr) return fail("Safari's process is not reachable");
#pragma clang diagnostic pop
  CGWindowID before = focusedWindow(pid);
  if (before != window) {
    makeKey(&psn, before, window);
    for (int i = 0; i < 20 && focusedWindow(pid) != window; i++) usleep(25000);
  }
  int sent = 0;
  for (; sent < count; sent++) {
    // keys posted to a process go to its key window: never type unless that is still the asked one
    if (focusedWindow(pid) != window || [NSWorkspace sharedWorkspace].frontmostApplication.processIdentifier == pid) break;
    CGKeyCode code = (CGKeyCode)atoi(specs[sent]);
    CGEventFlags flags = (strstr(specs[sent], "shift") ? kCGEventFlagMaskShift : 0) | (strstr(specs[sent], "option") ? kCGEventFlagMaskAlternate : 0);
    const char *ch = strchr(specs[sent], '='); // the letter itself, whatever the keyboard layout
    UniChar text = ch ? (UniChar)ch[1] : 0;
    for (int down = 1; down >= 0; down--) {
      CGEventRef e = CGEventCreateKeyboardEvent(NULL, code, down);
      CGEventSetFlags(e, flags);
      if (ch) CGEventKeyboardSetUnicodeString(e, 1, &text);
      CGEventPostToPid(pid, e);
      CFRelease(e);
      usleep(20000);
    }
    usleep(120000);
  }
  if (before && before != window) makeKey(&psn, window, before);
  if (sent == count) return 0;
  if (sent == 0) return fail("the window could not be given Safari's keyboard focus");
  fprintf(stderr, "stopped after %d of %d keys: the focus moved\n", sent, count);
  return 1;
}

int main(int argc, const char **argv) {
  @autoreleasepool {
    if (argc == 6 && !strcmp(argv[1], "screen")) return screen(atoi(argv[2]), atoi(argv[3]), argv[4], atof(argv[5]));
    if (argc >= 5 && !strcmp(argv[1], "keys")) return keys(atoi(argv[2]), (CGWindowID)strtoul(argv[3], NULL, 10), argc - 4, argv + 4);
    return fail("usage: vscreen screen|keys ...");
  }
}
