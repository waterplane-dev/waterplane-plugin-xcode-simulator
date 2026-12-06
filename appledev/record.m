/*
 * appledev.app: the camera half (record-iphone and doctor's camera line).
 * Objective-C because AVFoundation is; compiled with -fobjc-arc beside
 * appledev.c, which keeps the request, deadline and refusal machinery.
 *
 * record-iphone records the USB-connected iPhone's screen as QuickTime does:
 * CoreMediaIO is told to show screen-capture devices to this process, the
 * iPhone appears as an AVCaptureDevice whose modelID is "iOS Device", and an
 * AVCaptureMovieFileOutput writes video only (no audio connection is made) to
 * <cache>/rec-<time>.mov. The caller gives only the number of seconds; the
 * path is the app's own. Nothing is run, no program, no shell.
 *
 * The camera grant: appledev_camera_status() only reads it and never prompts
 * (doctor uses it). appledev_record_iphone() asks once if macOS has not asked
 * yet; that is the one place the system prompt can appear.
 */
#import <AVFoundation/AVFoundation.h>
#import <CoreMediaIO/CMIOHardware.h>
#include <stdio.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "record.h"

/* Never prompts: authorizationStatusForMediaType only reads the grant. */
const char *appledev_camera_status(void) {
  switch ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo]) {
    case AVAuthorizationStatusAuthorized: return "yes";
    case AVAuthorizationStatusDenied: return "no";
    case AVAuthorizationStatusRestricted: return "restricted";
    case AVAuthorizationStatusNotDetermined: return "not asked yet";
  }
  return "unknown";
}

static int rfail(int code, const char *msg) {
  fprintf(stderr, "appledev: record-iphone: %s\n", msg);
  return code;
}

#ifndef APPLEDEV_TEST
/* Spin the main run loop (CoreMediaIO's device notifications arrive on it)
 * until done() or the time is up. */
static int spin_until(double seconds, BOOL (^done)(void)) {
  CFAbsoluteTime end = CFAbsoluteTimeGetCurrent() + seconds;
  while (!done()) {
    if (CFAbsoluteTimeGetCurrent() >= end) return 0;
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.1, false);
  }
  return 1;
}

@interface AppledevRecDelegate : NSObject <AVCaptureFileOutputRecordingDelegate>
@property(atomic) BOOL started, finished;
@property(atomic, strong) NSError *error;
@end
@implementation AppledevRecDelegate
- (void)captureOutput:(AVCaptureFileOutput *)output didStartRecordingToOutputFileAtURL:(NSURL *)url
      fromConnections:(NSArray<AVCaptureConnection *> *)connections {
  self.started = YES;
}
- (void)captureOutput:(AVCaptureFileOutput *)output didFinishRecordingToOutputFileAtURL:(NSURL *)url
      fromConnections:(NSArray<AVCaptureConnection *> *)connections error:(NSError *)error {
  /* an "error" can still mean a complete file */
  NSNumber *ok = error.userInfo[AVErrorRecordingSuccessfullyFinishedKey];
  if (error && !(ok && ok.boolValue)) self.error = error;
  self.finished = YES;
}
@end

/* The iOS screen devices CoreMediaIO shows once allowed. */
static NSArray<AVCaptureDevice *> *ios_devices(void) {
  AVCaptureDeviceDiscoverySession *s = [AVCaptureDeviceDiscoverySession
      discoverySessionWithDeviceTypes:@[ AVCaptureDeviceTypeExternal ]
                            mediaType:nil
                             position:AVCaptureDevicePositionUnspecified];
  NSMutableArray *out = [NSMutableArray array];
  for (AVCaptureDevice *d in s.devices)
    if ([d.modelID isEqualToString:@"iOS Device"]) [out addObject:d];
  return out;
}
#endif

int appledev_record_iphone(const char *cache, int seconds, time_t deadline) {
  if (seconds < 1 || seconds > REC_MAX_S) return rfail(64, "seconds must be 1..600");
  /* everything below fits the request's deadline, or nothing starts */
  if (time(0) + REC_ASK_S + 2 * REC_FIND_S + seconds + REC_FINISH_S > deadline)
    return rfail(75, "not enough time left before the request's deadline");

  char path[1024];
  struct stat st;
  long now = (long)time(0);
  snprintf(path, sizeof path, "%s/rec-%ld.mov", cache, now);
  for (int i = 1; lstat(path, &st) == 0; i++) {
    if (i > 9) return rfail(73, "cannot pick a file name");
    snprintf(path, sizeof path, "%s/rec-%ld-%d.mov", cache, now, i);
  }

#ifdef APPLEDEV_TEST
  /* tests only: no device, no grant, no capture */
  printf("would record %d s\n", seconds);
  puts(path);
  return 0;
#else
  @autoreleasepool {
    /* the grant: ask once if macOS never has (the one place a prompt appears) */
    AVAuthorizationStatus a = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
    if (a == AVAuthorizationStatusNotDetermined) {
      __block BOOL answered = NO, granted = NO;
      [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL g) {
        granted = g;
        answered = YES;
      }];
      spin_until(REC_ASK_S, ^BOOL { return answered; });
      if (!granted)
        return rfail(77, answered ? "camera access was not allowed: System Settings > Privacy & Security > Camera > switch on appledev"
                                  : "the camera question was not answered in time; run it again and click Allow");
    } else if (a != AVAuthorizationStatusAuthorized) {
      return rfail(77, "no camera access: System Settings > Privacy & Security > Camera > switch on appledev");
    }

    /* let CoreMediaIO show screen-capture devices (the iPhone) to this process */
    CMIOObjectPropertyAddress prop = {kCMIOHardwarePropertyAllowScreenCaptureDevices,
                                      kCMIOObjectPropertyScopeGlobal, kCMIOObjectPropertyElementMain};
    UInt32 allow = 1;
    OSStatus os = CMIOObjectSetPropertyData(kCMIOObjectSystemObject, &prop, 0, NULL, sizeof allow, &allow);
    if (os != noErr) return rfail(1, "CoreMediaIO refused to show screen-capture devices");

    __block NSArray<AVCaptureDevice *> *found = @[];
    spin_until(REC_FIND_S, ^BOOL {
      found = ios_devices();
      return found.count > 0;
    });
    if (found.count == 0) return rfail(1, "no iPhone screen found: connect it by USB, unlock it and trust this Mac");
    if (found.count > 1) return rfail(1, "more than one iOS device connected; refusing to guess");
    AVCaptureDevice *dev = found[0];

    NSError *err = nil;
    AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:dev error:&err];
    if (!input) {
      fprintf(stderr, "appledev: record-iphone: cannot open %s: %s\n", dev.localizedName.UTF8String,
              err.localizedDescription.UTF8String ?: "unknown error");
      return 1;
    }
    AVCaptureSession *session = [[AVCaptureSession alloc] init];
    AVCaptureMovieFileOutput *movie = [[AVCaptureMovieFileOutput alloc] init];
    [session beginConfiguration];
    if (![session canAddInput:input] || ![session canAddOutput:movie]) {
      [session commitConfiguration];
      return rfail(1, "cannot set up the capture session");
    }
    /* video only: connect the video port by hand, never the audio one */
    [session addInputWithNoConnections:input];
    [session addOutputWithNoConnections:movie];
    NSMutableArray *ports = [NSMutableArray array];
    for (AVCaptureInputPort *p in input.ports)
      if ([p.mediaType isEqualToString:AVMediaTypeVideo] || [p.mediaType isEqualToString:AVMediaTypeMuxed]) {
        [ports addObject:p];
        break;
      }
    AVCaptureConnection *conn = ports.count ? [AVCaptureConnection connectionWithInputPorts:ports output:movie] : nil;
    if (!conn || ![session canAddConnection:conn]) {
      [session commitConfiguration];
      return rfail(1, "the iPhone offers no video to record");
    }
    [session addConnection:conn];
    [session commitConfiguration];
    [session startRunning];
    if (!session.running) return rfail(1, "the capture session did not start");

    AppledevRecDelegate *del = [[AppledevRecDelegate alloc] init];
    NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path]];
    [movie startRecordingToOutputFileURL:url recordingDelegate:del];
    if (!spin_until(REC_FIND_S, ^BOOL { return del.started || del.finished; }) || !del.started) {
      [session stopRunning];
      return rfail(1, del.error ? del.error.localizedDescription.UTF8String : "recording did not start");
    }
    spin_until(seconds, ^BOOL { return del.finished; });   /* wall clock: exactly `seconds` */
    [movie stopRecording];
    BOOL done = spin_until(REC_FINISH_S, ^BOOL { return del.finished; });
    [session stopRunning];
    if (!done) return rfail(1, "the movie file was not finished in time");
    if (del.error) {
      fprintf(stderr, "appledev: record-iphone: %s\n", del.error.localizedDescription.UTF8String ?: "recording failed");
      return 1;
    }
    puts(path);
    return 0;
  }
#endif
}
