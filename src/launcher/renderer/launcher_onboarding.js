'use strict';

const PROGRESS = 'fury-setup-step-v1';
const STEPS = ['microsoft', 'hypixel', 'urchin', 'aurora', 'minecraft'];
const PROVIDERS = {
    hypixel: {
        name: 'Hypixel',
        copy: 'Add a key to <strong>look up player stats and guilds</strong> in Fury. You can still <strong>play and track your games</strong> if you skip.',
        link: ['Get your API key from the Hypixel Developer Dashboard', 'https://developer.hypixel.net/dashboard/']
    },
    urchin: {
        name: 'Urchin',
        copy: 'See <strong>Urchin player tags</strong>. Run <strong><code>/dashboard</code></strong> in the Urchin Discord. If you added Urchin to your Discord apps, you can also run it in another server or a DM. Copy your <strong>Personal Key</strong>.',
        link: ['Open Urchin', 'https://urchin.gg/'],
        example: 'Urchin Discord example showing the dashboard command and where to reveal the Personal Key.'
    },
    aurora: {
        name: 'Aurora',
        copy: 'Unlock <strong>ping history</strong> and <strong>Denick lookups</strong>. Add Vega to your Discord apps, then run <strong><code>/api view</code></strong> in a DM with the bot. Copy the <strong>Aurora API Key</strong> from its reply and paste it here.',
        link: ['Open Vega on Discord', 'https://discord.com/oauth2/authorize?client_id=1244205279697174539'],
        example: 'Vega Discord example showing the /api view command and highlighting the Aurora API Key to copy.'
    }
};

function mount({document, node, button, invoke, clipboard, navigate, getState, refresh, openExternal}) {
    const grid = document.querySelector('.dashboard-main-grid');
    const panel = node('section', 'fury-onboarding');
    panel.setAttribute('aria-labelledby', 'fury-setup-title');
    grid.prepend(panel);
    const style = node('link', '');
    style.rel = 'stylesheet';
    style.href = 'src/launcher/styles/launcher_onboarding.css';
    document.head.append(style);
    const win = document.defaultView;
    const storage = win.localStorage;
    let progress = storage.getItem(PROGRESS);
    let authPending = false;
    let authError = '';
    let code = '';
    let url = '';
    let savedServers = false;
    let signature = '';
    let lastAccountKey;

    function setProgress(step) {
        progress = step;
        storage.setItem(PROGRESS, step);
    }

    function focusTitle() {
        panel.querySelector('h2')?.focus();
    }

    function move(step) {
        setProgress(step);
        render();
        if (step === 'done') grid.querySelector('.da-dashboard-start')?.focus({preventScroll: true});
        else focusTitle();
    }

    function send(name) {
        document.dispatchEvent(new win.CustomEvent(name));
    }

    function illustration(name, alt) {
        const figure = node('figure', 'fury-setup-example fury-setup-example-' + name);
        const image = node('img', '');
        image.src = 'assets/onboarding/' + name + '.webp';
        image.alt = alt;
        figure.append(image);
        if (name === 'microsoft') {
            const example = node('span', 'fury-setup-example-code', 'K7M4Q9TX');
            example.setAttribute('aria-hidden', 'true');
            figure.append(example);
        }
        if (name === 'minecraft') {
            for (let row = 0; row < 3; row++) {
                const logo = node('img', 'fury-setup-server-logo');
                logo.src = 'assets/fury-server-icon.png';
                logo.alt = '';
                logo.style.top = (6 + row * 32) + '%';
                figure.append(logo);
            }
        }
        return figure;
    }

    function heading(title, step, optional = false) {
        if (step) {
            panel.append(node('p', 'fury-setup-step',
                'Step ' + (STEPS.indexOf(step) + 1) + ' of ' + STEPS.length + (optional ? ' · Optional' : '')));
        }
        const label = node('h2', '', title);
        label.id = 'fury-setup-title';
        label.tabIndex = -1;
        panel.append(label);
    }

    function layout(copy, example) {
        const content = node('div', example ? 'fury-setup-content fury-setup-split' : 'fury-setup-content');
        content.append(copy);
        if (example) content.append(example);
        panel.append(content);
    }

    function showMicrosoft(account, wizard, missing) {
        heading('Sign in with Microsoft', wizard ? 'microsoft' : null);
        const content = node('div', '');
        const message = node('p', 'fury-onboarding-muted',
            'Fury needs your Microsoft sign-in so it can <strong>connect you to Hypixel with your Minecraft account</strong>.');
        content.append(message);
        const status = node('p', 'fury-onboarding-muted');
        status.setAttribute('role', 'status');
        if (authPending) {
            status.textContent = code ? 'Waiting for sign-in in your browser…' : 'Preparing Microsoft sign-in…';
            if (code) {
                const value = node('strong', 'fury-onboarding-code');
                value.textContent = code;
                content.append(value, button('Copy code', () => clipboard.writeText(code)));
            }
            content.append(status);
            const actions = node('div', 'fury-setup-actions');
            const reopen = button('Open browser again', () => {
                document.dispatchEvent(new win.CustomEvent('onboarding-open-browser', {detail: url}));
            }, 'primary');
            reopen.disabled = !url;
            const cancel = button('Cancel', async () => {
                cancel.disabled = true;
                try {
                    await invoke('auth:microsoft-cancel');
                } catch {
                    status.textContent = 'Could not cancel sign-in. Try again.';
                    cancel.disabled = false;
                }
            });
            actions.append(reopen, cancel);
            content.append(actions);
        } else if (missing || authError) {
            if (authError) {
                status.textContent = authError;
                content.append(status);
            }
            content.append(button(authError ? 'Try again' : 'Sign in with Microsoft', () => start(account), 'primary'));
        } else {
            status.textContent = 'Signed in as ' + (account.name || 'your Minecraft account') + '.';
            content.append(status, button('Continue', () => move('hypixel'), 'primary'));
        }
        layout(content, illustration('microsoft', 'Microsoft browser example showing where to paste the sign-in code from Fury.'));
    }

    function showProvider(provider, hasKey) {
        const {name, copy, link, example} = PROVIDERS[provider];
        const index = STEPS.indexOf(provider);
        const next = STEPS[index + 1];
        heading(name + ' API key', provider, true);
        const content = node('div', '');
        content.append(node('p', 'fury-onboarding-muted', copy));
        const form = node('form', 'fury-setup-api');
        const status = node('p', 'fury-setup-status');
        status.setAttribute('role', 'status');
        if (link) {
            const anchor = node('a', 'fury-setup-link', link[0] + ' ↗');
            anchor.href = link[1];
            anchor.addEventListener('click', async event => {
                event.preventDefault();
                try {
                    await openExternal(link[1]);
                } catch {
                    status.textContent = 'Could not open the website.';
                }
            });
            content.append(anchor);
        }
        const label = node('label', '', name + ' API key');
        const input = node('input', '');
        input.id = 'fury-setup-api-key';
        label.htmlFor = input.id;
        input.type = 'password';
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.placeholder = hasKey ? 'Paste a replacement key' : 'Paste API key';
        const submit = node('button', 'primary', 'Submit');
        submit.type = 'submit';
        const fields = node('div', 'fury-setup-actions fury-setup-fields');
        fields.append(input, submit);
        form.append(label, fields, status);
        content.append(form);
        layout(content, example ? illustration(provider, example) : null);

        const footer = node('footer', 'fury-setup-footer');
        const back = button('Back', () => move(STEPS[index - 1]));
        const skip = button(hasKey ? 'Continue with saved key' : 'Skip for now', () => move(next));
        footer.append(back, skip);
        panel.append(footer);

        form.addEventListener('submit', async event => {
            event.preventDefault();
            if (submit.disabled) return;
            const key = input.value.trim();
            if (!key) {
                status.textContent = 'Paste an API key to continue.';
                input.focus();
                return;
            }
            const controls = [input, submit, back, skip];
            controls.forEach(control => { control.disabled = true; });
            status.textContent = 'Checking your key…';
            try {
                const result = await invoke('api-key:test', {provider, key});
                if (!panel.contains(form)) return;
                if (!result?.ok || result.state === 'rate limited') {
                    status.textContent = result?.state === 'rate limited'
                        ? 'The service is busy. Try again in a moment.'
                        : result?.detail || 'Could not verify this key. Try again.';
                    return;
                }
                await invoke('settings:save-patch', {keys: {[provider]: key}});
                storage.setItem('fury-api-last-success-' + provider, String(Date.now()));
                if (progress === provider) move(next);
                void refresh();
            } catch {
                status.textContent = 'Could not save your key. Try again.';
            } finally {
                controls.forEach(control => { control.disabled = false; });
                if (panel.contains(form)) input.focus();
            }
        });
    }

    function showMinecraft() {
        heading('Add Fury servers', 'minecraft');
        const copy = node('div', '');
        const message = savedServers
            ? 'Fury servers are ready. Refresh <strong>Multiplayer</strong> to see them.'
            : 'Add Fury’s servers to your <strong>Minecraft Multiplayer</strong> list.';
        copy.append(node('p', 'fury-onboarding-muted', message));
        if (!savedServers) {
            const add = button('Add Fury servers', () => send('fury-setup-open-minecraft'), 'primary');
            add.setAttribute('aria-haspopup', 'dialog');
            add.setAttribute('aria-controls', 'minecraft-setup-dialog');
            copy.append(add);
        }
        layout(copy, illustration('minecraft', 'Example Minecraft Multiplayer list showing the three Fury server entries.'));
        const footer = node('footer', 'fury-setup-footer');
        footer.append(button('Back', () => move('aurora')),
            button(savedServers ? 'Finish setup' : 'Set up later', () => move('done'), savedServers ? 'primary' : ''));
        panel.append(footer);
    }

    function render() {
        const state = getState();
        const account = state?.viewedAccount;
        const missing = !account?.hasLogin || account.state === 'missing' || account.signInRequired;
        if (!authPending && lastAccountKey !== account?.key) authError = '';
        lastAccountKey = account?.key;
        if (state && progress !== 'done' && !STEPS.includes(progress)) {
            const existing = (state.accountCatalog || []).some(item => item.hasLogin)
                || Boolean(state.sessionHistory?.sessions?.length)
                || (account?.key && storage.getItem('fury-onboarded:' + account.key) === 'yes');
            setProgress(existing || !missing ? 'done' : 'microsoft');
        }
        const wizard = STEPS.includes(progress);
        const step = authPending || authError || missing ? 'microsoft' : progress;
        const visible = Boolean(state && (wizard || authPending || authError || missing));
        panel.hidden = !visible;
        grid.classList.toggle('fury-onboarding-active', visible && wizard);
        if (!visible) {
            if (signature) {
                signature = '';
                panel.replaceChildren();
            }
            return;
        }
        const hasKey = Boolean(state.settings?.keys?.[step]);
        const nextSignature = JSON.stringify([step, wizard, missing, authPending, authError, code, url, account?.key, hasKey, savedServers]);
        if (nextSignature === signature) return;
        signature = nextSignature;
        panel.replaceChildren();
        if (step === 'microsoft') showMicrosoft(account, wizard, missing);
        else if (step === 'minecraft') showMinecraft();
        else showProvider(step, hasKey);
    }

    async function start(account = null) {
        if (authPending) return;
        navigate('dashboard');
        authPending = true;
        authError = '';
        code = '';
        url = '';
        render();
        try {
            await invoke('auth:microsoft-login', account?.username || account?.name || '');
            if (progress === 'microsoft') setProgress('hypixel');
        } catch (error) {
            if (!/cancelled/i.test(error.message)) authError = error.message;
        } finally {
            await refresh();
            authPending = false;
            code = '';
            url = '';
            render();
            focusTitle();
        }
    }

    document.addEventListener('onboarding-code', event => {
        if (!authPending) return;
        event.preventDefault();
        code = event.detail?.code || '';
        url = event.detail?.directUrl || event.detail?.url || '';
        render();
    });
    document.addEventListener('fury-setup-minecraft-ready', () => {
        if (progress !== 'minecraft') return;
        savedServers = true;
        render();
        focusTitle();
    });
    document.addEventListener('fury-setup-reopen', () => {
        if (authPending || progress !== 'done') {
            navigate('dashboard');
            return;
        }
        authError = '';
        savedServers = false;
        navigate('dashboard');
        move('microsoft');
    });
    return {start, update: render};
}

module.exports = {mount};
