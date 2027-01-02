// 网页点选的截图:让网页视图自己把看得见的那一块画出来。不用屏幕录制权限,也拍不到别的窗口。
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

typedef void (*cc_web_snapshot_done)(void *context, const uint8_t *bytes, size_t length);
static const size_t kMaxWidth = 2400;
static const NSUInteger kMaxBytes = 4 * 1024 * 1024;

static NSData *cc_web_jpeg(NSImage *image) {
    CGImageRef full = [image CGImageForProposedRect:NULL context:nil hints:nil];
    if (!full) return nil;
    size_t width = CGImageGetWidth(full), height = CGImageGetHeight(full);
    if (!width || !height) return nil;
    double scale = width > kMaxWidth ? (double)kMaxWidth / width : 1;
    size_t w = MAX(1, (size_t)(width * scale)), h = MAX(1, (size_t)(height * scale));
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef canvas = CGBitmapContextCreate(NULL, w, h, 8, 0, space, (CGBitmapInfo)kCGImageAlphaNoneSkipLast);
    CGColorSpaceRelease(space);
    if (!canvas) return nil;
    CGContextSetRGBFillColor(canvas, 1, 1, 1, 1);
    CGContextFillRect(canvas, CGRectMake(0, 0, w, h));
    CGContextSetInterpolationQuality(canvas, kCGInterpolationHigh);
    CGContextDrawImage(canvas, CGRectMake(0, 0, w, h), full);
    CGImageRef drawn = CGBitmapContextCreateImage(canvas);
    CGContextRelease(canvas);
    if (!drawn) return nil;
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:drawn];
    CGImageRelease(drawn);
    NSData *data = nil;
    for (NSNumber *quality in @[@0.85, @0.6, @0.35]) {
        data = [rep representationUsingType:NSBitmapImageFileTypeJPEG properties:@{ NSImageCompressionFactor: quality }];
        if (data.length <= kMaxBytes) return data;
    }
    return nil;
}

// 在主线程上调;done 一定会被调一次,没拍成时长度是 0。
void cc_web_snapshot(void *view, void *context, cc_web_snapshot_done done) {
    WKWebView *web = (__bridge WKWebView *)view;
    [web takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *error) {
        NSData *data = image ? cc_web_jpeg(image) : nil;
        done(context, data.bytes, data.length);
    }];
}
