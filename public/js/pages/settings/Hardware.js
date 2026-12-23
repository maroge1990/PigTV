/**
 * Settings › Status › Show details: the graphics hardware the server found, and looking again.
 * A panel of its own, made by SettingsPage (pages/Settings.js) as `hardware`; `page` is that page (#64).
 */
class HardwareSettings {
    constructor(page) {
        this.page = page;
    }

    /**
     * What the server found, read when the details open
     */
    async loadHardwareInfo({ redetect = false } = {}) {
        const container = document.getElementById('hw-info-container');
        if (!container) return;

        try {
            // #61 (0367): "Re-detect GPU" probes again (a device passed through after the container started).
            const [hwInfo, settings] = await Promise.all([redetect ? API.settings.detectHardware() : API.settings.hardware(), API.settings.get().catch(() => null)]);
            const e = (v) => UI.escape(v);

            const detected = [];

            // Only show detected hardware
            if (hwInfo.nvidia?.available) {
                detected.push(`<div class="hw-info-item hw-available">
                    <span class="hw-badge">NVIDIA</span>
                    <span class="hw-name">${e(hwInfo.nvidia.name)}</span>
                </div>`);
            }

            if (hwInfo.amf?.available) {
                detected.push(`<div class="hw-info-item hw-available">
                    <span class="hw-badge">AMD</span>
                    <span class="hw-name">${e(hwInfo.amf.name || 'Available')}</span>
                </div>`);
            }

            if (hwInfo.qsv?.available) {
                detected.push(`<div class="hw-info-item hw-available">
                    <span class="hw-badge">Intel QSV</span>
                    <span class="hw-name">Available</span>
                </div>`);
            }

            if (hwInfo.vaapi?.available) {
                detected.push(`<div class="hw-info-item hw-available">
                    <span class="hw-badge">VAAPI</span>
                    <span class="hw-name">${e(hwInfo.vaapi.device || 'Available')}</span>
                </div>`);
            }

            // D-92: one chosen when there was a switch for it is used until it is given up here
            const kept = settings && settings.hwEncoder && settings.hwEncoder !== 'auto' ? settings.hwEncoder : null;
            let html;
            if (detected.length > 0) {
                html = `<div class="hw-info-grid">${detected.join('')}</div>`;
                html += `<p class="hint" style="margin-top: var(--space-sm);">Recommended encoder: <strong>${e(hwInfo.recommended)}</strong></p>`;
            } else {
                html = `<p class="hint">No GPU acceleration detected.${kept ? '' : ' Using software encoding.'}</p>`;
            }

            if (kept) {
                html += `<p class="hint">Encoder in use: <strong>${e(HardwareSettings.ENCODERS[kept] || kept)}</strong>, chosen earlier.</p>
                    <p><button type="button" class="btn btn-sm btn-secondary" data-hw-auto>Choose the encoder automatically</button></p>`;
            }

            html += `<p style="margin-top: var(--space-sm);"><button type="button" class="btn btn-sm btn-secondary" data-hw-redetect>Re-detect GPU</button>`
                + `${redetect ? ' <span class="setting-hint">Detected again just now.</span>' : ''}</p>`;
            container.innerHTML = html;
            this.wireHwRedetect(container);
        } catch (err) {
            console.error('Error loading hardware info:', err);
            UI.setState(container, 'error', 'The hardware information could not be loaded.', { run: () => this.loadHardwareInfo({ redetect }) });
        }
    }

    wireHwRedetect(container) {
        const auto = container.querySelector?.('[data-hw-auto]');
        auto?.addEventListener('click', async () => {
            auto.disabled = true;
            try {
                await API.settings.update({ hwEncoder: 'auto' });
            } catch (err) {
                auto.disabled = false;
                UI.toast(UI.errorText(err, 'The encoder could not be changed.'), { kind: 'error' });
                return;
            }
            this.loadHardwareInfo();
        });
        const button = container.querySelector?.('[data-hw-redetect]');
        button?.addEventListener('click', () => {
            button.disabled = true;
            button.textContent = 'Detecting…';
            this.loadHardwareInfo({ redetect: true });
        });
    }
}

HardwareSettings.ENCODERS = { nvenc: 'NVIDIA', amf: 'AMD', qsv: 'Intel QSV', vaapi: 'VAAPI', software: 'Software' };
