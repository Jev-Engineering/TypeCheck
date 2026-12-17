import {
    ADMIN_ONLY,
    CAPABILITIES,
    type Capability,
    type RoleGrant,
} from '../../../shared/domain.js';
import { api, message } from '../api.js';
import { badge, button, check, field, h, panel, pretty, select } from '../dom.js';
import { confirmAction } from '../modal.js';
import { admin, can, state } from '../state.js';

export async function permissionsPage(
    parent: HTMLElement,
    render: () => Promise<void>,
): Promise<void> {
    const grants = await api<RoleGrant[]>('grants');
    const role = select(
        state.meta.roles.map(r => [r.id, r.name]),
        state.meta.roles.find(r => r.id !== state.guild)?.id ?? state.guild,
    );
    const matrix = h('div', { class: 'permission-grid' });
    const toggles = new Map<Capability, HTMLInputElement>();

    const update = () => {
        matrix.replaceChildren();
        toggles.clear();
        const grant = grants.find(g => g.roleId === role.value);
        for (const cap of CAPABILITIES) {
            const reserved = ADMIN_ONLY.includes(cap);
            const item = check(
                pretty(cap),
                reserved ? false : (grant?.capabilities.includes(cap) ?? false),
                reserved ? 'Server managers only' : undefined,
            );
            item.box.disabled =
                reserved || (!admin() && (!can(cap) || cap === 'moderators.delegate'));
            toggles.set(cap, item.box);
            matrix.append(item.node);
        }
    };

    role.onchange = update;
    update();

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
            field('Discord role', role),
            matrix,
            h(
                'div',
                { class: 'actions' },
                button('Save role permissions', async () => {
                    if (
                        role.value === state.guild &&
                        !(await confirmAction(
                            'Grant access to @everyone?',
                            'These capabilities will be available to every member of this Discord server.',
                        ))
                    ) {
                        return;
                    }
                    const old = grants.find(g => g.roleId === role.value);
                    await api(`grants/${role.value}`, 'PUT', {
                        revision: old?.revision ?? 0,
                        capabilities: [...toggles].filter(([, v]) => v.checked).map(([c]) => c),
                    });
                    await render();
                    message('Role permissions saved.');
                }),
                button(
                    'Revoke this role’s grant',
                    async () => {
                        const old = grants.find(g => g.roleId === role.value);
                        if (!old) {
                            throw new Error('This role has no grant');
                        }
                        await api(`grants/${role.value}`, 'DELETE', { revision: old.revision });
                        await render();
                    },
                    'danger',
                ),
            ),
        ),
    );
    parent.append(
        panel(
            'Your effective permissions',
            `User ${state.authority!.userId} · ${admin() ? 'Server management access' : 'Delegated role access'}`,
            h('div', { class: 'cap-list' }, ...state.authority!.capabilities.map(c => badge(pretty(c)))),
        ),
    );
}
