/**
 * The right-click menu, and hiding a channel.
 * One part of ChannelList (components/ChannelList.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

/** @satisfies {ThisType<ChannelList>} */
const ChannelListContextMenu = {
    /**
     * Show context menu
     */
    showContextMenu(e, type, data) {
        e.preventDefault();
        this.contextMenu.dataset.type = type;
        this.contextMenu.dataset.sourceId = data.sourceId || '';
        this.contextMenu.dataset.itemId = type === 'group' ? data.group : data.channelId;
        // Hiding changes the lineup for everyone, which only an admin may do.
        const hide = this.contextMenu.querySelector('[data-action="hide"]');
        if (hide) hide.style.display = window.app?.currentUser?.role === 'admin' ? '' : 'none';

        this.contextMenu.style.left = `${e.clientX}px`;
        this.contextMenu.style.top = `${e.clientY}px`;
        this.contextMenu.classList.add('active');
    },

    /**
     * Hide context menu
     */
    hideContextMenu() {
        this.contextMenu.classList.remove('active');
    },

    /**
     * Handle context menu action
     */
    async handleContextAction(e) {
        const action = e.target.dataset.action;
        const { type, sourceId, itemId } = this.contextMenu.dataset;

        switch (action) {
            case 'play':
                if (type === 'channel') {
                    await this.selectChannel({ channelId: itemId, sourceId });
                }
                break;
            case 'hide':
                if (type === 'channel') await this.hideChannel(sourceId, itemId);
                break;
        }

        this.hideContextMenu();
    },

    /** Hide a channel from the list, and offer to undo it: Undo shows the same channel again (API.channels.show). */
    async hideChannel(sourceId, itemId) {
        const same = (c) => c.id === itemId && String(c.sourceId) === String(sourceId);
        const index = this.channels.findIndex(same);
        const channel = this.channels[index];
        const source = this.sourceSelect.value;
        try {
            await API.channels.hide(parseInt(sourceId), 'channel', itemId);
        } catch (err) {
            console.error('Error hiding channel:', err);
            UI.toast(UI.errorText(err, 'Could not hide the channel.'), { kind: 'error' });
            return;
        }
        // The library lists only visible channels: drop it here too, from the view and (Codex r5) the whole library
        // Live games plays from, together.
        const libIndex = (this.libraryChannels || []).findIndex(same);
        const libChannel = libIndex >= 0 ? this.libraryChannels[libIndex] : null;
        const afterHide = this.channels.filter(c => !same(c));
        const libAfterHide = this.libraryChannels ? this.libraryChannels.filter(c => !same(c)) : this.libraryChannels;
        this.channels = afterHide;
        this.libraryChannels = libAfterHide;
        this.render();
        // Codex r6: a load asked for before the hide would bring the channel back: ask again (the older answer is dropped)
        if (this.isLoading) this.loadChannels();
        UI.toast('Channel hidden', { action: { label: 'Undo', run: async () => {
            await API.channels.show(parseInt(sourceId), 'channel', itemId);
            if (this.isLoading) { this.loadChannels(); return; } // Codex r6: an older load in flight: ask again
            if (channel && this.channels === afterHide && this.libraryChannels === libAfterHide && this.sourceSelect.value === source) {
                // Nothing changed since the hide (same list, same source filter): the row goes back where it was.
                this.channels.splice(Math.min(index, this.channels.length), 0, channel);
                if (libChannel && this.libraryChannels) this.libraryChannels.splice(Math.min(libIndex, this.libraryChannels.length), 0, libChannel);
                this.render();
            } else {
                // The list was replaced meanwhile (another source chosen): reload it for the current selection,
                // never put this row into someone else's list.
                await this.loadChannels();
            }
        } } });
    }
};
Object.assign(ChannelList.prototype, ChannelListContextMenu);
