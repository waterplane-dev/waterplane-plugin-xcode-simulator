/* appledev.app: what appledev.c needs from record.m. */
#ifndef APPLEDEV_RECORD_H
#define APPLEDEV_RECORD_H
#include <time.h>

/* record-iphone's time budget (seconds). Asking for the grant, finding the
 * iPhone, the recording starting, the longest recording and finishing the
 * file all fit inside APP_DEADLINE_S (test/appledev.test.mjs pins it). */
#define REC_MAX_S 600
#define REC_ASK_S 45
#define REC_FIND_S 10
#define REC_FINISH_S 15

const char *appledev_camera_status(void);   /* never prompts */
int appledev_record_iphone(const char *cache, int seconds, time_t deadline);
#endif
