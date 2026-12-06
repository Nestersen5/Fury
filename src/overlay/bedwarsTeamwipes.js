'use strict';

function createBedwarsTeamwipeTracker({ playerTeam, teamMembers }) {
    const finals = new Map();
    const eliminatedTeams = new Set();
    const teamwipers = new Set();
    let active = false;

    function reset() {
        active = false;
        finals.clear();
        eliminatedTeams.clear();
        teamwipers.clear();
    }

    function observe(event) {
        if (!active || event.confidence !== 'confirmed') return null;
        let team;
        if (event.type === 'final_kill') {
            team = playerTeam(event.victim);
            const actorTeam = playerTeam(event.actor);
            if (!team || !actorTeam || team === actorTeam) return null;
            const victim = event.victim.toLowerCase();
            const actor = event.actor.toLowerCase();
            const previous = finals.get(victim);
            // A duplicate is harmless. Conflicting credit cannot prove a wipe.
            finals.set(victim, previous === undefined || previous === actor ? actor : null);
        } else if (event.type === 'team_eliminated') {
            team = event.targetTeam;
            eliminatedTeams.add(team);
        } else {
            return null;
        }
        if (!eliminatedTeams.has(team)) return null;

        const members = new Set(teamMembers(team).map(name => name.toLowerCase()));
        if (members.size < 2) return null;
        const [first] = members;
        const killer = finals.get(first);
        if (!killer || teamwipers.has(killer)) return null;
        for (const member of members) {
            if (finals.get(member) !== killer) return null;
        }
        teamwipers.add(killer);
        return killer;
    }

    return {
        get active() { return active; },
        start() { active = true; },
        reset,
        observe,
        has: name => teamwipers.has(name.toLowerCase())
    };
}

module.exports = { createBedwarsTeamwipeTracker };
