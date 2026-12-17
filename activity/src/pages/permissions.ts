import {
    ADMIN_ONLY,
    CAPABILITIES,
    canManageServer,
    type Authority,
    type Capability,
    type RoleGrant,
} from '../../../shared/domain.js';
import { api, message } from '../api.js';
import { badge, button, check, field, h, panel, pretty, select } from '../dom.js';
import { confirmAction } from '../modal.js';
import { admin, can, state, type Metadata } from '../state.js';

export function sortRoles<T extends { id: string; name: string; position?: number }>(
    roles: readonly T[],
    guildId: string,
): T[] {
    return [...roles].sort((a, b) => {
        const aEveryone = a.id === guildId ? 1 : 0;
        const bEveryone = b.id === guildId ? 1 : 0;
        if (aEveryone !== bEveryone) {
            return aEveryone - bEveryone;
        }
        const positionDiff = (b.position ?? 0) - (a.position ?? 0);
        if (positionDiff !== 0) {
            return positionDiff;
        }
        return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
    });
}

export function roleEditRestriction(
    roleId: string,
    authority:
        | Pick<Authority, 'guildId' | 'roles' | 'capabilities' | 'owner' | 'administrator' | 'manageGuild'>
        | null
        | undefined,
    grant?: Pick<RoleGrant, 'capabilities'>,
): string | null {
    if (!authority) {
        return 'Sign in again to manage role permissions.';
    }
    if (canManageServer(authority)) {
        return null;
    }
    if (roleId === authority.guildId) {
        return 'Only server managers can edit or revoke @everyone permissions.';
    }
    if (authority.roles.includes(roleId)) {
        return 'You cannot edit or revoke grants for your own Discord role to prevent self-escalation or lockout.';
    }
    const outOfScope = (grant?.capabilities ?? []).some(
        c => !authority.capabilities.includes(c) || c === 'moderators.delegate',
    );
    if (outOfScope) {
        return 'This role includes capabilities outside your delegation scope and can only be changed by a server manager.';
    }
    return null;
}

export async function permissionsPage(
    parent: HTMLElement,
    render: () => Promise<void>,
): Promise<void> {
    const [grants, meta] = await Promise.all([
        api<RoleGrant[]>('grants'),
        api<Metadata>('meta'),
    ]);
    if (!parent.isConnected) {
        return;
    }
    state.meta = meta;
    const sorted = sortRoles(state.meta.roles, state.guild);
    const isManager = admin();
    const defaultRole =
        sorted.find(r => !roleEditRestriction(r.id, state.authority, grants.find(g => g.roleId === r.id)))
            ?.id ??
        sorted.find(r => r.id !== state.guild)?.id ??
        sorted[0]?.id ??
        state.guild;

    const roleLabel = (r: { id: string; name: string }) => {
        if (isManager) {
            return r.name;
        }
        if (r.id === state.guild) {
            return `${r.name} (server managers only)`;
        }
        if (state.authority?.roles.includes(r.id)) {
            return `${r.name} (your role · read-only)`;
        }
        return r.name;
    };

    const role = select(
        sorted.map(r => [r.id, roleLabel(r)]),
        defaultRole,
    );
    const guardrail = h('p', { class: 'notice', role: 'status' });
    guardrail.hidden = true;
    const matrix = h('div', { class: 'permission-grid' });
    const toggles = new Map<Capability, HTMLInputElement>();

    const saveButton = button('Save role permissions', async () => {
        const old = grants.find(g => g.roleId === role.value);
        const restriction = roleEditRestriction(role.value, state.authority, old);
        if (restriction) {
            throw new Error(restriction);
        }
        if (
            role.value === state.guild &&
            !(await confirmAction(
                'Grant access to @everyone?',
                'These capabilities will be available to every member of this Discord server.',
            ))
        ) {
            return;
        }
        await api(`grants/${role.value}`, 'PUT', {
            revision: old?.revision ?? 0,
            capabilities: [...toggles].filter(([, v]) => v.checked).map(([c]) => c),
        });
        await render();
        message('Role permissions saved.');
    });
    saveButton.type = 'submit';

    const revokeButton = button(
        'Revoke this role’s grant',
        async () => {
            const old = grants.find(g => g.roleId === role.value);
            const restriction = roleEditRestriction(role.value, state.authority, old);
            if (restriction) {
                throw new Error(restriction);
            }
            if (!old) {
                throw new Error('This role has no grant');
            }
            const roleName = sorted.find(r => r.id === role.value)?.name ?? role.value;
            if (
                !(await confirmAction(
                    `Revoke grant for ${roleName}?`,
                    'Members who rely on this role grant will immediately lose these delegated TypeCheck capabilities.',
                ))
            ) {
                return;
            }
            await api(`grants/${role.value}`, 'DELETE', { revision: old.revision });
            await render();
            message('Role grant revoked.');
        },
        'danger',
    );

    const update = () => {
        matrix.replaceChildren();
        toggles.clear();
        const grant = grants.find(g => g.roleId === role.value);
        const restriction = roleEditRestriction(role.value, state.authority, grant);
        if (restriction) {
            guardrail.textContent = restriction;
            guardrail.hidden = false;
        } else {
            guardrail.textContent = '';
            guardrail.hidden = true;
        }
        for (const cap of CAPABILITIES) {
            const reserved = ADMIN_ONLY.includes(cap);
            const item = check(
                pretty(cap),
                reserved ? false : (grant?.capabilities.includes(cap) ?? false),
                reserved ? 'Server managers only' : undefined,
            );
            item.box.disabled =
                Boolean(restriction) ||
                reserved ||
                (!isManager && (!can(cap) || cap === 'moderators.delegate'));
            toggles.set(cap, item.box);
            matrix.append(item.node);
        }
        const saveLocked = Boolean(restriction) || !role.value;
        saveButton.disabled = saveLocked;
        saveButton.dataset.locked = String(saveLocked);

        const revokeLocked = Boolean(restriction) || !grant;
        revokeButton.disabled = revokeLocked;
        revokeButton.dataset.locked = String(revokeLocked);
    };

    role.onchange = update;
    update();

    const form = h(
        'form',
        { class: 'form-stack', novalidate: '' },
        field('Discord role', role),
        guardrail,
        matrix,
        h('div', { class: 'actions' }, saveButton, revokeButton),
    );
    let submitting = false;
    form.addEventListener('submit', event => {
        event.preventDefault();
        if (submitting || saveButton.disabled || saveButton.getAttribute('aria-busy') === 'true') {
            return;
        }
        submitting = true;
        try {
            saveButton.click();
        } finally {
            submitting = false;
        }
    });

    parent.append(
        h(
            'div',
            { class: 'notice' },
            'The server owner and members with Administrator or Manage Server have full TypeCheck access automatically. Everyone else needs a TypeCheck role grant. Backend requests recheck current roles; hiding a control is not an authorization boundary.',
        ),
    );
    parent.append(
        panel(
            'Delegated capabilities',
            'Grant only the capabilities needed for the role. Image changes invalidate dependent approvals.',
            form,
        ),
    );
    parent.append(
        panel(
            'Your effective permissions',
            `User ${state.authority!.userId} · ${isManager ? 'Server management access' : 'Delegated role access'}`,
            h('div', { class: 'cap-list' }, ...state.authority!.capabilities.map(c => badge(pretty(c)))),
        ),
    );
}
