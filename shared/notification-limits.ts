// Worker reports to the parent. Models routinely write 1-5 KB (#697), so these
// limits sit well above that while still keeping the parent session small.
export const MAX_PARENT_NOTIFICATION_BYTES = 8 * 1024;
export const MAX_QUIET_STATE_UPDATE_BYTES = 16 * 1024;
export const MAX_QUIET_STATE_BATCH_BYTES = 32 * 1024;
export const MAX_QUIET_STATE_RECEIPT_BYTES = 16 * 1024;
// Wakes are grouped into one message up to this size. A larger wake goes out on its own.
export const MAX_QUIET_STATE_WAKE_BYTES = 6000;
