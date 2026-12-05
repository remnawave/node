export const XRAY_DEFAULT_POLICY_MODEL = {
    policy: {
        levels: {
            '0': {
                statsUserUplink: true,
                statsUserDownlink: true,
                statsUserOnline: true,
            },
        },
        system: {
            statsInboundDownlink: true,
            statsInboundUplink: true,
            statsOutboundDownlink: true,
            statsOutboundUplink: true,
        },
    },
} as const;

export const XRAY_DEFAULT_STATS_MODEL = {
    stats: {},
} as const;

export const XRAY_DEFAULT_API_MODEL = {
    api: {
        services: ['HandlerService', 'StatsService', 'RoutingService'],
        tag: 'REMNAWAVE_API',
    },
} as const;

export const XRAY_API_INBOUND_TAG = 'REMNAWAVE_API_INBOUND';

export const XRAY_API_INBOUND_MODEL = ({ xtlsApiSocketPath }: { xtlsApiSocketPath: string }) =>
    ({
        tag: XRAY_API_INBOUND_TAG,
        listen: `@${xtlsApiSocketPath}`,
        protocol: 'tunnel',
    }) as const;

export const XRAY_ROUTING_RULES_MODEL = {
    inboundTag: [XRAY_API_INBOUND_TAG],
    outboundTag: 'REMNAWAVE_API',
} as const;

export const XRAY_TORRENT_BLOCKER_ROUTING_RULES_MODEL = ({
    webhookUrl,
}: {
    webhookUrl: string;
}) => ({
    protocol: ['bittorrent'],
    outboundTag: 'RW_TB_OUTBOUND_BLOCK',
    webhook: {
        url: webhookUrl,
        deduplication: 5,
    },
});

export const XRAY_TORRENT_BLOCKER_OUTBOUND_MODEL = {
    tag: 'RW_TB_OUTBOUND_BLOCK',
    protocol: 'blackhole',
} as const;

export const XRAY_TORRENT_BLOCKER_OUTBOUND_TAG = 'RW_TB_OUTBOUND_BLOCK';
