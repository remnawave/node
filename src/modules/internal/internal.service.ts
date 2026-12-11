import ems from 'enhanced-ms';

import { Injectable, Logger } from '@nestjs/common';

import { HashedSet } from '@remnawave/hashed-set';

import { StartXrayCommand } from '@libs/contracts/commands';
import { AddUserCommand, CipherType } from '@libs/contracts/commands/handler';

export const XRAY_USERS_LOCK = 'xray:users';

const CIPHERS = new Map([
    ['aes-128-gcm', CipherType.AES_128_GCM],
    ['aes-256-gcm', CipherType.AES_256_GCM],
    ['chacha20-ietf-poly1305', CipherType.CHACHA20_POLY1305],
    ['xchacha20-ietf-poly1305', CipherType.XCHACHA20_POLY1305],
]);

type Target = AddUserCommand.Request['data'][number];

function managedInbounds(config: Record<string, unknown>) {
    if (!Array.isArray(config.inbounds)) return [];
    return config.inbounds.filter(
        ({ tag, protocol }) =>
            tag && ['vless', 'trojan', 'shadowsocks', 'hysteria', 'masque'].includes(protocol),
    );
}

// Keep references to the original clients. Dynamic updates use the same id for panel hashes.
interface Client {
    id: string;
    uuid?: string;
    flow?: string;
    password?: string;
    auth?: string;
    pass?: string;
    method?: string;
    cipherType?: CipherType;
}

class InboundUsers {
    // null means a mutation may have reached Xray but was not acknowledged.
    public readonly users = new Map<string, Client | null>();
    private readonly uuids = new HashedSet();

    constructor(
        public readonly type: Target['type'] | null,
        public readonly cipherType: CipherType,
        private readonly flow: string,
    ) {}

    public matches(client: Client, target: Target, uuid: string): boolean {
        if (client.id !== uuid) return false;
        if (target.type === 'vless') {
            // Only startup clients inherit the inbound flow. gRPC sets it explicitly.
            const flow = client.uuid !== undefined ? client.flow : client.flow || this.flow;
            return (client.uuid ?? client.id) === target.uuid && flow === target.flow;
        }
        if (target.type === 'shadowsocks') {
            const cipher = client.method ? CIPHERS.get(client.method) : client.cipherType;
            if ((cipher ?? this.cipherType) !== target.cipherType) return false;
        }
        return (client.password ?? client.auth ?? client.pass) === target.password;
    }

    public set(username: string, client: Client | null | undefined): void {
        const previous = this.users.get(username);
        if (previous) this.uuids.delete(previous.id);
        if (client) this.uuids.add(client.id);
        if (client === undefined) this.users.delete(username);
        else this.users.set(username, client);
    }

    public get membership(): HashedSet | undefined {
        // The panel hashes distinct UUIDs, even if two usernames share one.
        if (this.users.size !== this.uuids.size) {
            this.uuids.clear();
            for (const client of this.users.values()) {
                if (!client) return undefined;
                this.uuids.add(client.id);
            }
        }
        return this.uuids;
    }
}

@Injectable()
export class InternalService {
    private readonly logger = new Logger(InternalService.name);

    private xrayConfig: null | Record<string, unknown> = null;
    private emptyConfigHash: null | string = null;
    public readonly inbounds = new Map<string, InboundUsers>();

    public async getXrayConfig(): Promise<Record<string, unknown>> {
        if (!this.xrayConfig) {
            return {};
        }

        return this.xrayConfig;
    }

    public extractUsersFromConfig(
        hashes: StartXrayCommand.Request['internals']['hashes'],
        newConfig: Record<string, unknown>,
    ): void {
        this.cleanup();

        this.emptyConfigHash = hashes.emptyConfig;
        this.xrayConfig = newConfig;

        this.logger.debug(JSON.stringify(hashes));

        this.logger.log(`Starting user extraction from inbounds...`);
        this.logger.log(`▸ Empty Config Hash: ${this.emptyConfigHash}`);

        const start = performance.now();
        const remoteHashByTag = new Map(hashes.inbounds.map((i) => [i.tag, i.hash]));
        for (const { tag, protocol, settings } of managedInbounds(newConfig)) {
            const clients = settings?.clients ?? settings?.users ?? [];
            const method = settings?.method || 'chacha20-ietf-poly1305';
            let type = protocol;
            if (protocol === 'shadowsocks' && method.startsWith('2022-blake3-')) {
                // With no initial users Xray creates a single-user handler without UserManager.
                type = clients.length ? 'shadowsocks22' : null;
            }

            const inbound = new InboundUsers(
                type,
                CIPHERS.get(method) ?? CipherType.UNKNOWN,
                settings?.flow ?? '',
            );
            if (Array.isArray(clients)) {
                for (const client of clients) {
                    if (client.email) inbound.set(client.email, client.id ? client : null);
                }
            }
            this.inbounds.set(tag, inbound);
            this.logger.log(
                `▸ ${tag} · ${inbound.users.size} users · ${inbound.membership?.hash64String} (${remoteHashByTag.get(tag) ?? 'N/A'})`,
            );
        }

        const result = ems(performance.now() - start, {
            extends: 'short',
            includeMs: true,
        });

        this.logger.log(`User extraction completed in ${result ? result : '0ms'}`);
    }

    public isNeedRestartCore(
        incomingHashes: StartXrayCommand.Request['internals']['hashes'],
        config: Record<string, unknown>,
    ): boolean {
        const start = performance.now();
        try {
            if (!this.emptyConfigHash) {
                return true;
            }

            if (incomingHashes.emptyConfig !== this.emptyConfigHash) {
                this.logger.warn('Detected changes in Xray Core base configuration');
                return true;
            }

            // The base hash covers the whole profile. Empty active tags have no user hash.
            const active = managedInbounds(config);
            if (
                active.length !== this.inbounds.size ||
                active.some(({ tag }) => !this.inbounds.has(tag))
            ) {
                this.logger.warn('Active Xray Core inbounds have changed');
                return true;
            }

            const incoming = new Map(incomingHashes.inbounds.map((item) => [item.tag, item]));
            for (const [inboundTag, inbound] of this.inbounds) {
                const remote = incoming.get(inboundTag);
                if (!remote && !inbound.users.size) continue;
                const users = inbound.membership;
                if (
                    !remote ||
                    users?.hash64String !== remote.hash ||
                    users.size !== remote.usersCount
                ) {
                    this.logger.warn(
                        `User configuration changed for inbound ${inboundTag} (${users?.hash64String ?? 'unconfirmed'} → ${remote?.hash})`,
                    );
                    return true;
                }
                incoming.delete(inboundTag);
            }
            if (incoming.size) return true;

            this.logger.log('Xray Core configuration is up-to-date - no restart required');

            return false;
        } catch (error) {
            this.logger.error(`Failed to check if Xray Core restart is needed: ${error}`);
            return true;
        } finally {
            const result = ems(performance.now() - start, {
                extends: 'short',
                includeMs: true,
            });
            this.logger.log(`Configuration hash check completed in ${result ? result : '0ms'}`);
        }
    }

    public cleanup(): void {
        this.logger.log('Cleaning up internal service.');

        this.inbounds.clear();
        this.xrayConfig = null;
        this.emptyConfigHash = null;
    }
}
