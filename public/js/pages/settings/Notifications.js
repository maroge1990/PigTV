/**
 * Settings › Status › Notifications (R11): the address the server sends its alerts to, their format, and a test.
 * A panel of its own, made by SettingsPage (pages/Settings.js) as `notifications`; `page` is that page (#64).
 */
class NotificationSettings {
    constructor(page) {
        this.page = page;
    }

    initNotifications() {
        document.getElementById('notify-save')?.addEventListener('click', () => this.saveNotifications());
        document.getElementById('notify-test')?.addEventListener('click', () => this.testNotification());
    }

    /** Read when Status opens, not every 5 s with the rest of it: what is being typed stays. */
    async loadNotifications() {
        const panel = document.getElementById('status-notifications');
        const status = document.getElementById('notify-status');
        if (!panel) return;
        SettingsPage.lockPanel(panel, 'loading');
        try {
            const s = await API.settings.get();
            document.getElementById('notify-url').value = s.notifyWebhookUrl || '';
            document.getElementById('notify-format').value = s.notifyWebhookFormat === 'text' ? 'text' : 'json';
            SettingsPage.lockPanel(panel, 'ready');
            if (status) status.textContent = '';
        } catch (err) {
            console.error('Failed to load the notification settings:', err);
            SettingsPage.lockPanel(panel, 'failed');
            UI.setState(status, 'error', 'The notification settings could not be loaded.', { run: () => this.loadNotifications() });
        }
    }

    async saveNotifications() {
        const status = document.getElementById('notify-status');
        try {
            await API.settings.update({
                notifyWebhookUrl: document.getElementById('notify-url').value.trim(),
                notifyWebhookFormat: document.getElementById('notify-format').value
            });
            if (status) status.textContent = 'Saved';
        } catch (err) {
            if (status) status.textContent = UI.errorText(err, 'The notification settings were not saved.');
        }
    }

    async testNotification() {
        const status = document.getElementById('notify-status');
        if (status) status.textContent = 'Sending…';
        try {
            const r = await API.settings.testNotification();
            const why = r.skipped === 'no webhook' ? 'save an address first'
                : r.status ? 'the address answered with an error' : r.error === 'timeout' ? 'no answer in 10 s' : 'could not reach the address';
            if (status) status.textContent = r.sent ? 'Sent' : `Not sent: ${why}`;
        } catch (err) {
            if (status) status.textContent = UI.errorText(err, 'The test could not be sent.');
        }
    }
}
