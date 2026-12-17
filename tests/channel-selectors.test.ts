import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { ChannelMetadata } from '../shared/channels.js';
import { channelMultiSelect, channelSelect, roleMultiSelect } from '../activity/src/channel-selectors.js';

// Just enough of the DOM for <select>, <optgroup> and <option>, following the HTML rules the selectors rely on.
class FakeNode {
    children: FakeNode[] = []; textContent = ''; className = ''; label = ''; disabled = false; multiple = false; size = 0; selected = false;
    private ownValue: string | undefined;
    private listeners = new Map<string, (() => void)[]>();
    constructor(readonly tagName: string) {}
    append(...nodes: FakeNode[]) { this.children.push(...nodes); }
    prepend(...nodes: FakeNode[]) { this.children.unshift(...nodes); }
    addEventListener(type: string, listener: () => void) { this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]); }
    dispatch(type: string) { for (const listener of this.listeners.get(type) ?? []) listener(); }
    /** select.options: every option, including those inside optgroups, in tree order. */
    get options(): FakeNode[] { return this.children.flatMap(child => child.tagName === 'option' ? [child] : child.tagName === 'optgroup' ? child.children.filter(c => c.tagName === 'option') : []); }
    get selectedOptions() { return this.options.filter(option => option.selected); }
    get value(): string {
        if (this.tagName === 'option') return this.ownValue ?? this.textContent;
        return this.selectedOptions[0]?.value ?? '';
    }
    set value(next: string) {
        if (this.tagName === 'option') { this.ownValue = next; return; }
        let found = false;
        for (const option of this.options) { option.selected = !found && option.value === next; found ||= option.selected; }
    }
}

function fakeDocument(t: TestContext) {
    const g = globalThis as { document?: unknown };
    const previous = g.document;
    g.document = { createElement: (tag: string) => new FakeNode(tag) };
    t.after(() => { g.document = previous; });
}

const groupsOf = (select: FakeNode) => select.children.map(child => child.tagName === 'optgroup'
    ? { group: child.label, options: child.children.map(option => [option.value, option.textContent]) }
    : { option: [child.value, child.textContent] });

const CATEGORY = '100000000000000010';
const channels: ChannelMetadata[] = [
    { id: '100000000000000013', name: 'rules', type: 0, parent_id: CATEGORY, position: 2 },
    { id: CATEGORY, name: 'Community', type: 4, position: 0 },
    { id: '100000000000000011', name: 'general', type: 0, parent_id: null, position: 0 },
    { id: '100000000000000012', name: 'news', type: 5, parent_id: CATEGORY, position: 1 },
    { id: '100000000000000014', name: 'voice', type: 2, parent_id: CATEGORY, position: 0 },
    { id: '100000000000000015', name: '', type: 0, parent_id: null, position: 1 },
];

test('channel multi-select groups text and announcement channels under category headings', t => {
    fakeDocument(t);
    const picker = channelMultiSelect('Monitored channels', channels, ['100000000000000012']);
    const input = picker.input as unknown as FakeNode, node = picker.node as unknown as FakeNode;
    assert.equal(node.tagName, 'label');
    assert.equal(node.className, 'field channel-picker');
    assert.equal(node.children[0]!.textContent, 'Monitored channels');
    assert.equal(node.children[1], input);
    assert.equal(input.multiple, true);
    assert.equal(input.size, 8);
    assert.equal(input.disabled, false);
    assert.deepEqual(groupsOf(input), [
        { group: 'Uncategorized', options: [['100000000000000011', 'general'], ['100000000000000015', 'Unnamed channel']] },
        { group: 'Community', options: [['100000000000000012', 'news'], ['100000000000000013', 'rules']] },
    ]);
    assert.ok(!input.options.some(option => option.value === CATEGORY || option.value === '100000000000000014'), 'categories and voice channels are not selectable');
    assert.deepEqual(picker.values(), ['100000000000000012']);
});

test('saved channels Discord no longer returns stay selected under an Unavailable heading', t => {
    fakeDocument(t);
    const gone = '100000000000000099';
    const picker = channelMultiSelect('Excluded channels', channels, ['100000000000000011', gone]);
    const input = picker.input as unknown as FakeNode;
    assert.deepEqual(groupsOf(input).at(-1), { group: 'Unavailable channels', options: [[gone, `Unavailable channel (${gone})`]] });
    assert.deepEqual(picker.values(), ['100000000000000011', gone], 'a refresh does not silently drop a saved selection');
});

test('multi-select reports the selected values on change and ignores disabled placeholders', t => {
    fakeDocument(t);
    const seen: string[][] = [];
    const picker = channelMultiSelect('Monitored channels', channels, [], values => seen.push(values));
    const input = picker.input as unknown as FakeNode;
    assert.deepEqual(picker.values(), []);
    input.options.find(option => option.value === '100000000000000013')!.selected = true;
    input.options.find(option => option.value === '100000000000000011')!.selected = true;
    input.dispatch('change');
    assert.deepEqual(seen, [['100000000000000011', '100000000000000013']]);

    const empty = channelMultiSelect('Monitored channels', [{ id: CATEGORY, name: 'Community', type: 4 }], [], values => seen.push(values));
    const emptyInput = empty.input as unknown as FakeNode;
    assert.equal(emptyInput.disabled, true);
    assert.deepEqual(groupsOf(emptyInput), [{ option: ['', 'No text or announcement channels are available.'] }]);
    emptyInput.options[0]!.selected = true;
    emptyInput.dispatch('change');
    assert.deepEqual(seen.at(-1), [], 'the disabled placeholder is never reported as a channel');
    assert.deepEqual(empty.values(), []);
    // Without a callback a change is harmless.
    const silent = channelMultiSelect('Monitored channels', channels);
    (silent.input as unknown as FakeNode).dispatch('change');
});

test('role multi-select lists roles highest first and keeps unavailable saved roles', t => {
    fakeDocument(t);
    const roles = [{ id: 'r-low', name: 'Member', position: 1 }, { id: 'r-high', name: 'Moderator', position: 5 }, { id: 'r-none', name: 'Unpositioned' }];
    const picker = roleMultiSelect('Exempt roles', roles, ['r-high', 'r-gone']);
    const input = picker.input as unknown as FakeNode;
    assert.deepEqual(groupsOf(input), [
        { option: ['r-high', 'Moderator'] }, { option: ['r-low', 'Member'] }, { option: ['r-none', 'Unpositioned'] },
        { option: ['r-gone', 'Unavailable role (r-gone)'] },
    ]);
    assert.deepEqual(picker.values(), ['r-high', 'r-gone']);
    assert.deepEqual(roles.map(role => role.id), ['r-low', 'r-high', 'r-none'], 'the caller\'s role list is not reordered');

    const empty = roleMultiSelect('Exempt roles', []);
    const emptyInput = empty.input as unknown as FakeNode;
    assert.equal(emptyInput.disabled, true);
    assert.deepEqual(groupsOf(emptyInput), [{ option: ['', 'No roles are available.'] }]);
    assert.deepEqual(empty.values(), []);
});

test('log channel select offers an empty choice first and keeps an unavailable saved channel', t => {
    fakeDocument(t);
    const select = channelSelect(channels, '100000000000000013') as unknown as FakeNode;
    assert.equal(select.multiple, false);
    assert.deepEqual(groupsOf(select)[0], { option: ['', 'No log channel'] });
    assert.equal(select.value, '100000000000000013');

    const gone = '100000000000000099';
    const kept = channelSelect(channels, gone, 'Keep current log destination') as unknown as FakeNode;
    assert.deepEqual(groupsOf(kept)[0], { option: ['', 'Keep current log destination'] });
    assert.deepEqual(groupsOf(kept).at(-1), { option: [gone, `Unavailable channel (${gone})`] });
    assert.equal(kept.value, gone);

    const none = channelSelect(channels) as unknown as FakeNode;
    assert.equal(none.value, '');
    assert.equal(none.options.filter(option => option.value === '').length, 1, 'no unavailable entry is added for an empty selection');
});
