import { isDeepStrictEqual } from 'node:util';

import { XRAY_API_INBOUND_TAG } from '@libs/contracts/constants/xray';

type TJson = Record<string, unknown>;

export interface IHotReloadPlan {
    replacedOutbounds: string[];
    addOutbounds: TJson[];
    routing: TJson | null;
    removedOutbounds: string[];
    removeInbounds: string[];
    addInbounds: TJson[];
}

export interface IInboundUserHashes {
    current: Map<string, string>;
    incoming: Map<string, string>;
}

interface ITagDiff {
    upsert: TJson[];
    replaced: string[];
    removed: string[];
}

const HOT_KEYS = new Set(['inbounds', 'outbounds', 'routing']);

export const planHotReload = (
    prev: TJson,
    next: TJson,
    users: IInboundUserHashes,
): IHotReloadPlan | string => {
    for (const key of new Set([...Object.keys(prev), ...Object.keys(next)])) {
        if (!HOT_KEYS.has(key) && !isDeepStrictEqual(prev[key], next[key])) {
            return `"${key}" changed`;
        }
    }

    const { rules: prevRules, balancers: prevBalancers, ...prevRouting } = asObject(prev.routing);
    const { rules: nextRules, balancers: nextBalancers, ...nextRouting } = asObject(next.routing);

    if (!isDeepStrictEqual(prevRouting, nextRouting)) {
        return 'routing settings besides rules/balancers changed';
    }

    const outbounds = diffByTag(prev.outbounds, next.outbounds, isDeepStrictEqual);
    if (typeof outbounds === 'string') return outbounds;

    const inbounds = diffByTag(prev.inbounds, next.inbounds, (a, b) => isSameInbound(a, b, users));
    if (typeof inbounds === 'string') return inbounds;

    if (firstTag(prev.outbounds) !== firstTag(next.outbounds)) {
        return 'default (first) outbound changed';
    }

    if ([...inbounds.replaced, ...inbounds.removed].includes(XRAY_API_INBOUND_TAG)) {
        return 'API inbound changed';
    }

    const routingChanged =
        !isDeepStrictEqual(prevRules, nextRules) ||
        !isDeepStrictEqual(prevBalancers, nextBalancers);

    return {
        replacedOutbounds: outbounds.replaced,
        addOutbounds: outbounds.upsert,
        routing: routingChanged ? asObject(next.routing) : null,
        removedOutbounds: outbounds.removed,
        removeInbounds: [...inbounds.replaced, ...inbounds.removed],
        addInbounds: inbounds.upsert,
    };
};

const diffByTag = (
    prevList: unknown,
    nextList: unknown,
    isSame: (a: TJson, b: TJson) => boolean,
): ITagDiff | string => {
    const prevByTag = indexByTag(prevList);
    const nextByTag = indexByTag(nextList);

    if (!prevByTag || !nextByTag) {
        return 'inbound/outbound without a unique tag';
    }

    const diff: ITagDiff = { upsert: [], replaced: [], removed: [] };

    for (const [tag, item] of nextByTag) {
        const old = prevByTag.get(tag);

        if (!old) {
            diff.upsert.push(item);
        } else if (!isSame(old, item)) {
            diff.upsert.push(item);
            diff.replaced.push(tag);
        }
    }

    for (const tag of prevByTag.keys()) {
        if (!nextByTag.has(tag)) diff.removed.push(tag);
    }

    return diff;
};

const isSameInbound = (a: TJson, b: TJson, users: IInboundUserHashes): boolean => {
    const incoming = users.incoming.get(b.tag as string);

    if (incoming === undefined) return isDeepStrictEqual(a, b);

    return (
        users.current.get(b.tag as string) === incoming &&
        isDeepStrictEqual(withoutClients(a), withoutClients(b)) &&
        isSameSharedClients(a, b)
    );
};

const withoutClients = (inbound: TJson): TJson => ({
    ...inbound,
    settings: { ...asObject(inbound.settings), clients: null },
});

const isSameSharedClients = (a: TJson, b: TJson): boolean => {
    const prevById = new Map(clientsOf(a).map((client) => [client.id, client]));

    return clientsOf(b).every(
        (client) => !prevById.has(client.id) || isDeepStrictEqual(prevById.get(client.id), client),
    );
};

const clientsOf = (inbound: TJson): TJson[] => {
    const clients = asObject(inbound.settings).clients;

    return Array.isArray(clients) ? clients : [];
};

const indexByTag = (list: unknown): Map<string, TJson> | null => {
    const byTag = new Map<string, TJson>();

    for (const item of Array.isArray(list) ? list : []) {
        const tag = asObject(item).tag;

        if (typeof tag !== 'string' || tag === '' || byTag.has(tag)) return null;

        byTag.set(tag, item);
    }

    return byTag;
};

const firstTag = (list: unknown): unknown => (Array.isArray(list) ? asObject(list[0]).tag : null);

const asObject = (value: unknown): TJson =>
    typeof value === 'object' && value !== null ? (value as TJson) : {};
