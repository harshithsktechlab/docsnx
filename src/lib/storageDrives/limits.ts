/** Shared by server and browser, so no imports here. */

export const GB = 1024 ** 3;
/** Free drive-to-drive migration per account when the super admin has set nothing. */
export const DEFAULT_FREE_MIGRATION_GB = 10;
export const FREE_MIGRATION_GB_CEILING = 10_000;
/** Daily reminders to delete the old drive's data after a switch, when the super admin has set nothing. */
export const DEFAULT_OLD_DRIVE_REMINDER_DAYS = 5;
export const OLD_DRIVE_REMINDER_DAYS_CEILING = 30;
