// Evaluated inside the page by consent-browser.py. Reads what a person would see and changes nothing.
() => {
    const heading = [...document.querySelectorAll('h2')].find(h => h.textContent === 'Optional data use');
    const panel = heading?.closest('section');
    const active = document.activeElement;
    const status = document.querySelector('main > .notice');
    const boxes = panel ? [...panel.querySelectorAll('input[type=checkbox]')] : [];
    return {
        documentOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        panelOverflow: panel ? panel.scrollWidth > panel.clientWidth + 1 : false,
        choices: Object.fromEntries(boxes.map(box => [box.name, box.checked])),
        disabled: boxes.map(box => box.disabled),
        unlabelled: boxes.filter(box => !box.labels?.[0]?.textContent.trim()).length,
        links: panel ? [...panel.querySelectorAll('a')].map(a => a.textContent) : [],
        status: status && !status.hidden ? { role: status.getAttribute('role'), text: status.textContent } : null,
        statusFocused: status !== null && active === status,
        focusedName: active?.name || active?.textContent?.trim().slice(0, 80) || '',
        focusOutline: active ? getComputedStyle(active).outlineStyle : 'none',
    };
}
