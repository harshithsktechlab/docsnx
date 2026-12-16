'use client';

import React from 'react';

/** What is and is not read from a mailbox. Shown before every mail approval. */
export default function MailConsentNotes({ provider }) {
  return (
    <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
      <li>DocsNX reads only the <b>subject</b>, the <b>sender&apos;s address</b> and the <b>attachment name</b> of your mail. It does not read the message text.</li>
      <li>An attachment is downloaded only after you tick it and press Continue. It then goes through the usual upload and categorising step.</li>
      <li>You can untick anything you do not want, and disconnect at any time.</li>
      <li>{provider === 'gmail'
        ? 'Google will ask you to allow "read" access to Gmail — that is the narrowest permission Google offers that lets attachments be downloaded. DocsNX uses it only as described here.'
        : 'Microsoft will ask you to allow "Read your mail" — the narrowest permission Microsoft offers that lets attachments be downloaded. DocsNX uses it only as described here.'}</li>
    </ul>
  );
}
