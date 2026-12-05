// The Notifier port: OS notifications raised by the server when something needs
// the user. What to notify, and batching, live in needs-you.ts; the real adapter
// that shows them is os-notifier.ts.

// `url` opens the dashboard at the Ticket or Plan when the notification is clicked.
export type Notification = { title: string; body: string; url: string };

export interface Notifier {
  notify(notification: Notification): void;
}

export const silentNotifier: Notifier = { notify: () => {} };
