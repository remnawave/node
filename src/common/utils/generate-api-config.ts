import { hasCapNetAdmin } from 'sockdestroy';

import { XRAY_INTERNAL_FULL_WEBHOOK_PATH } from '@libs/contracts/constants';
import {
    XRAY_API_INBOUND_MODEL,
    XRAY_DEFAULT_API_MODEL,
    XRAY_DEFAULT_POLICY_MODEL,
    XRAY_DEFAULT_STATS_MODEL,
    XRAY_ROUTING_RULES_MODEL,
    XRAY_TORRENT_BLOCKER_OUTBOUND_MODEL,
    XRAY_TORRENT_BLOCKER_ROUTING_RULES_MODEL,
} from '@libs/contracts/constants/xray';

import { IPolicyConfig, IPolicyLevel } from './interfaces';

interface IRoutingXrayConfig {
    script?: string;
    rules: {
        ruleTag?: string;
        webhook?: {
            url: string;
            deduplication: number;
        };
        [key: string]: unknown;
    }[];
}

interface IGenerateApiConfigParams {
    config: Record<string, unknown>;
    torrentBlockerState: {
        enabled: boolean;
        includeRuleTags: Set<string>;
        rulePosition: number;
    };
    internal: {
        socketPath: string;
        token: string;
        xtlsApiSocketPath: string;
    };
}

export const generateApiConfig = (args: IGenerateApiConfigParams): Record<string, unknown> => {
    const { config, torrentBlockerState, internal } = args;

    const policyConfig = config.policy as undefined | IPolicyConfig;
    const hasCapNetAdminResult = hasCapNetAdmin();

    const builtLevels: Record<string, IPolicyLevel> = {};

    for (const [level, levelConfig] of Object.entries(policyConfig?.levels ?? {})) {
        builtLevels[level] = {
            ...levelConfig,
            statsUserUplink: false,
            statsUserDownlink: false,
            statsUserOnline: false,
        };
    }

    builtLevels['0'] = {
        ...policyConfig?.levels?.['0'],
        statsUserUplink: XRAY_DEFAULT_POLICY_MODEL.policy.levels['0'].statsUserUplink,
        statsUserDownlink: XRAY_DEFAULT_POLICY_MODEL.policy.levels['0'].statsUserDownlink,
        statsUserOnline: hasCapNetAdminResult,
    };

    const builtPolicy: IPolicyConfig = {
        levels: builtLevels,
        system: XRAY_DEFAULT_POLICY_MODEL.policy.system,
    };

    const routing = config.routing as unknown as IRoutingXrayConfig | undefined;

    const result = {
        ...config,
        ...XRAY_DEFAULT_STATS_MODEL,
        ...XRAY_DEFAULT_API_MODEL,
        inbounds: [
            XRAY_API_INBOUND_MODEL({
                xtlsApiSocketPath: internal.xtlsApiSocketPath,
            }),
            ...(Array.isArray(config.inbounds) ? config.inbounds : []),
        ],
        outbounds: [...(Array.isArray(config.outbounds) ? config.outbounds : [])],
        policy: builtPolicy,
        routing: {
            ...routing,
            rules: [
                ...(routing?.script ? [] : [XRAY_ROUTING_RULES_MODEL]),
                ...(routing?.rules ?? []).filter((rule) => rule.outboundTag !== 'REMNAWAVE_API'),
            ],
        },
    };

    if (torrentBlockerState.enabled) {
        const webhookUrl = buildWebhookUrl(internal);
        const routing = result.routing as IRoutingXrayConfig;

        result.outbounds.push(XRAY_TORRENT_BLOCKER_OUTBOUND_MODEL);

        routing.rules.splice(
            resolveRuleIndex(torrentBlockerState.rulePosition, routing.rules.length),
            0,
            XRAY_TORRENT_BLOCKER_ROUTING_RULES_MODEL({ webhookUrl }),
        );

        if (torrentBlockerState.includeRuleTags.size > 0) {
            for (const rule of routing.rules) {
                if (
                    rule.ruleTag &&
                    typeof rule.ruleTag === 'string' &&
                    torrentBlockerState.includeRuleTags.has(rule.ruleTag)
                ) {
                    rule.webhook = {
                        url: webhookUrl,
                        deduplication: 5,
                    };
                }
            }
        }
    }

    return result;
};

const resolveRuleIndex = (position: number, rulesLength: number): number => {
    const userRulesCount = rulesLength - 1;

    if (!Number.isInteger(position) || position <= 0) {
        return 1;
    }

    return 1 + Math.min(position, userRulesCount);
};

const buildWebhookUrl = (internal: { socketPath: string; token: string }): string => {
    return `@${internal.socketPath}:${XRAY_INTERNAL_FULL_WEBHOOK_PATH}?token=${internal.token}`;
};
