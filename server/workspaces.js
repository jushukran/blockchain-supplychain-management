'use strict';

const express = require('express');

const ID = /^[A-Z0-9][A-Z0-9-]{1,31}$/;
const refuse = (status, message) => Object.assign(new Error(message), { status });

// One customer each. The original workspace, from before there were several, has an empty id.
function createWorkspaces(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
        INSERT OR IGNORE INTO workspaces VALUES ('', 'Original workspace', 'ACTIVE', '${new Date().toISOString()}');`);
    // Setting up was cut short by a restart. Such a workspace never opened, so its id is free again.
    db.exec("DELETE FROM workspaces WHERE status = 'SETTING_UP'");
    const get = (id) => db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id) ?? null;
    return {
        get,
        list: () => db.prepare('SELECT id, name, status, created_at AS createdAt FROM workspaces ORDER BY created_at').all(),
        add(id, name) {
            if (typeof id !== 'string' || !ID.test(id)) throw refuse(400, 'A workspace id has 2 to 32 capital letters, digits or dashes');
            const label = String(name ?? '').trim();
            if (!label || label.length > 100) throw refuse(400, 'Give the workspace a name');
            const { changes } = db.prepare('INSERT INTO workspaces VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').run(id, label, 'SETTING_UP', new Date().toISOString());
            if (!changes) throw refuse(409, 'That workspace id is taken');
        },
        // Only for one that never opened: it has no records yet.
        drop: (id) => db.prepare("DELETE FROM workspaces WHERE id = ? AND status = 'SETTING_UP'").run(id),
        setStatus(id, status) {
            if (!['ACTIVE', 'SUSPENDED'].includes(status)) throw refuse(400, 'Choose ACTIVE or SUSPENDED');
            if (!get(id)) throw refuse(404, 'There is no such workspace');
            db.prepare('UPDATE workspaces SET status = ? WHERE id = ?').run(status, id);
        },
    };
}

// Every workspace starts with these: its owner, a read-only overseer, and the identity buyers' checks are made with.
const FOUNDERS = [['public', 'public'], ['regulator', 'owner'], ['overseer', 'overseer']];

// For whoever runs Trace. These routes manage workspaces and never read what is in them.
function workspaceRoutes({ workspaces, accounts, enrol, inviteLink, anchors }) {
    const router = express.Router();
    router.use((req, res, next) => next(req.user.type === 'platform' ? undefined : refuse(403, 'Only the platform administrator can do this')));
    router.get('/', (req, res) => res.json(workspaces.list()));
    router.get('/fingerprint', (req, res) => res.json({ problem: anchors.problem() }));
    router.post('/', async (req, res) => {
        const { id, name, adminName, adminUsername } = req.body;
        const person = accounts.check({ name: adminName, username: adminUsername });
        workspaces.add(id, name);
        try {
            for (const [kind, who] of FOUNDERS) await enrol(kind, who, id);
            const account = accounts.add({ ...person, identity: `${id}/owner`, admin: true }, req.account.id);
            workspaces.setStatus(id, 'ACTIVE');
            res.status(201).json({ id, link: inviteLink(accounts.invite(account, req.account.id)) });
        } catch (error) {
            workspaces.drop(id);
            throw error;
        }
    });
    // In the body, because the original workspace's id is empty and can't be part of an address.
    router.post('/status', (req, res) => {
        workspaces.setStatus(String(req.body.id ?? ''), req.body.status);
        res.json({ ok: true });
    });
    return router;
}

module.exports = { FOUNDERS, createWorkspaces, workspaceRoutes };
