/** What `?email_sync=<status>` means, for every page a connect flow returns to. Client-safe. */
export const RETURN_MESSAGES: Record<string, ['success' | 'error', string]> = {
  connected: ['success', 'Mailbox connected. We are checking for documents now.'],
  shared: ['success', 'That mailbox was already connected, so it is now used here as well.'],
  cancelled: ['error', 'Connection cancelled. Nothing was linked.'],
  admin_approval: ['error', 'Your organisation requires an IT admin to approve DocsNX before this mailbox can be connected.'],
  missing_scope: ['error', 'Permission to read attachments was not granted, so the mailbox was not linked. Try again and keep that box ticked.'],
  no_refresh_token: ['error', 'The provider did not allow ongoing access. Remove DocsNX from your account\'s connected apps, then try again.'],
  not_configured: ['error', 'This provider is not set up on this server yet.'],
  forbidden: ['error', 'You cannot connect a mailbox here.'],
  invalid_state: ['error', 'That connection attempt expired. Please try again.'],
  missing_code: ['error', 'The provider did not return a result. Please try again.'],
  api_not_enabled: ['error', 'The Gmail API is not switched on for this app yet. Enable the Gmail API in the Google Cloud project, wait a minute, then try again.'],
  access_refused: ['error', 'The provider refused access to the mailbox. Make sure the account is a listed test user and the mail permission box was ticked, then try again.'],
  error: ['error', 'Could not connect the mailbox. Please try again.'],
};
