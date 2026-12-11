import { getSemaphore } from '@henrygd/semaphore';
import ems from 'enhanced-ms';
import { locks } from 'node:worker_threads';
import pMap from 'p-map';
import { hasCapNetAdmin } from 'sockdestroy';

import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { EventBus } from '@nestjs/cqrs';

import { XtlsApi } from '@remnawave/xtls-sdk';
import { InjectXtls } from '@remnawave/xtls-sdk-nestjs';

import { ok, TResult } from '@common/types';

import { DropConnectionsEvent } from '../_plugin/events/drop-connections';
import { InternalService, XRAY_USERS_LOCK } from '../internal/internal.service';
import {
    AddUserRequestDto,
    AddUsersRequestDto,
    DropIpsRequestDto,
    DropUsersConnectionsRequestDto,
    RemoveUserRequestDto,
    RemoveUsersRequestDto,
} from './dtos';
import { AddUserResponseModel, RemoveUserResponseModel, GenericResponseModel } from './models';

type Target = AddUserRequestDto['data'][number];
type BulkUser = AddUsersRequestDto['users'][number];
type UserUpdate = { username: string; data?: AddUserRequestDto | BulkUser };

@Injectable()
export class HandlerService implements OnModuleInit {
    private readonly logger = new Logger(HandlerService.name);
    private readonly bulkSlots = getSemaphore(undefined, 20);
    private capNetAdminAvailable = false;

    constructor(
        @InjectXtls() private readonly xtlsApi: XtlsApi,
        private readonly internalService: InternalService,
        private readonly eventBus: EventBus,
    ) {}

    public async onModuleInit(): Promise<void> {
        try {
            if (!hasCapNetAdmin()) {
                this.capNetAdminAvailable = false;
                this.logger.warn('CAP_NET_ADMIN is not available.');
            } else {
                this.capNetAdminAvailable = true;
                this.logger.log('[OK] CAP_NET_ADMIN is available');
            }
        } catch (error: unknown) {
            this.logger.error(error);
        }
    }

    public async addUser(data: AddUserRequestDto): Promise<TResult<AddUserResponseModel>> {
        const username = data.data[0]?.username;
        if (!username || data.data.some((item) => item.username !== username)) {
            return ok(new AddUserResponseModel(false, 'Expected one user'));
        }
        return this.updateUsers([{ username, data }], AddUserResponseModel);
    }

    public async removeUser(data: RemoveUserRequestDto): Promise<TResult<RemoveUserResponseModel>> {
        return this.updateUsers([{ username: data.username }], RemoveUserResponseModel);
    }

    public async addUsers(data: AddUsersRequestDto): Promise<TResult<AddUserResponseModel>> {
        const tm = performance.now();
        try {
            const { affectedInboundTags, users } = data;
            this.logger.log(
                `Adding ${users.length} users to inbounds: ${affectedInboundTags.join(', ')}`,
            );
            return await this.updateUsers(
                users.map((user) => ({ username: user.userData.userId, data: user })),
                AddUserResponseModel,
            );
        } finally {
            this.logger.log(
                'Users addition took: ' +
                    ems(performance.now() - tm, {
                        extends: 'short',
                        includeMs: true,
                    }),
            );
        }
    }

    public async removeUsers(
        data: RemoveUsersRequestDto,
    ): Promise<TResult<RemoveUserResponseModel>> {
        const tm = performance.now();
        try {
            this.logger.log(
                `Removing ${data.users.length} users from inbounds: ${Array.from(this.internalService.inbounds.keys()).join(', ')}`,
            );
            return await this.updateUsers(
                data.users.map((user) => ({ username: user.userId })),
                RemoveUserResponseModel,
            );
        } finally {
            this.logger.log(
                'Users removal took: ' +
                    ems(performance.now() - tm, {
                        extends: 'short',
                        includeMs: true,
                    }),
            );
        }
    }

    public async dropUsersConnections(
        data: DropUsersConnectionsRequestDto,
    ): Promise<TResult<GenericResponseModel>> {
        try {
            const { userIds } = data;

            for (const userId of userIds) {
                const userIps = await this.getUserIps(userId);
                this.eventBus.publish(new DropConnectionsEvent(userIps));
            }

            return ok(new GenericResponseModel(true));
        } catch (error) {
            this.logger.error(error);
            return ok(new GenericResponseModel(false));
        }
    }

    public async dropIps(data: DropIpsRequestDto): Promise<TResult<GenericResponseModel>> {
        try {
            const { ips } = data;

            this.eventBus.publish(new DropConnectionsEvent(ips));

            return ok(new GenericResponseModel(true));
        } catch (error) {
            this.logger.error(error);
            return ok(new GenericResponseModel(false));
        }
    }

    private updateUsers<T>(
        users: UserUpdate[],
        Response: new (success: boolean, error: string | null) => T,
    ): Promise<TResult<T>> {
        // A restart must not split an update. Reserve every username before the first
        // RPC so a later revocation cannot overtake the tail of a batch.
        return locks.request(XRAY_USERS_LOCK, { mode: 'shared' }, async () => {
            const queue = users.map((user) => {
                const lock = getSemaphore(`handler:user:${user.username}`);
                return { user, lock, ready: lock.acquire() };
            });

            // Share capacity across batches without delaying unrelated single-user requests.
            const slots = queue.length > 1 ? this.bulkSlots : null;
            let firstError: string | null = null;
            const run = async ({ user, lock, ready }: (typeof queue)[number]) => {
                await ready;
                if (slots) await slots.acquire();
                try {
                    const error = await this.reconcile(user);
                    if (error !== null) {
                        this.logger.error(`Failed to update user ${user.username}: ${error}`);
                        firstError ??= error;
                    }
                } catch (error) {
                    this.logger.error(error);
                    firstError ??= error instanceof Error ? error.message : 'Failed to update user';
                } finally {
                    slots?.release();
                    lock.release();
                }
            };

            if (slots) await pMap(queue, run, { concurrency: 8 });
            else if (queue.length) await run(queue[0]);

            return ok(new Response(firstError === null, firstError));
        });
    }

    private async reconcile({ username, data }: UserUpdate): Promise<string | null> {
        if (!username) return 'Missing username';

        const bulk = data && 'inboundData' in data;
        const uuid = bulk ? data.userData.vlessUuid : data?.hashData.vlessUuid;
        const rotate = bulk ? data.userData.hashUuid !== uuid : !!data?.hashData.prevVlessUuid;
        const items = bulk ? this.bulkTargets(data) : (data?.data ?? []);
        const targets = new Map(items.map((item) => [item.tag, item]));
        const { inbounds } = this.internalService;
        const remove = uuid === undefined;
        if (remove && !inbounds.size) return null;

        // Preserve the legacy IP drop on explicit removals and single-user rotations.
        const userIps = remove || (!bulk && rotate) ? await this.getUserIps(username) : null;
        let error: string | null = null;

        // Only changed or missing targets should remain for the add pass.
        for (const [tag, inbound] of inbounds) {
            if (!inbound.type) continue;
            const current = inbound.users.get(username);
            const target = targets.get(tag);
            if (target && target.type !== inbound.type) {
                targets.delete(tag);
                error ??= `Protocol mismatch for inbound ${tag}`;
                if (!rotate) continue;
            }
            if (!remove && !rotate) {
                if (current === undefined) continue;
                if (target && current && inbound.matches(current, target, uuid)) {
                    targets.delete(tag);
                    continue;
                }
            }

            inbound.set(username, null);
            const removed = await this.xtlsApi.handler.removeUser(tag, username);
            if (removed.isOk) {
                inbound.set(username, undefined);
            } else {
                targets.delete(tag);
                error ??= removed.message ?? `Failed to remove user from ${tag}`;
            }
        }

        if (remove || userIps) this.eventBus.publish(new DropConnectionsEvent(userIps));
        if (remove) return error;

        for (const [tag, item] of targets) {
            const inbound = inbounds.get(tag);
            if (!inbound?.type) {
                error ??= `Inbound ${tag} unavailable for user updates, restart required`;
                continue;
            }

            inbound.set(username, null);
            let result = await this.addToXray(item);
            if (result.isOk && result.data?.isAdded === false) {
                // A stale account with this username may have different credentials.
                const removed = await this.xtlsApi.handler.removeUser(tag, username);
                if (!removed.isOk) {
                    error ??= removed.message ?? `Failed to remove user from ${tag}`;
                    continue;
                }
                result = await this.addToXray(item);
            }
            if (result.isOk && result.data?.isAdded) {
                inbound.set(username, { ...item, id: uuid });
            } else {
                error ??= result.message ?? `Failed to add user to ${tag}`;
            }
        }

        return error;
    }

    private bulkTargets({ userData, inboundData }: BulkUser): Target[] {
        const { userId: username, vlessUuid, ssPassword, trojanPassword } = userData;
        return inboundData.map((item) => {
            switch (item.type) {
                case 'vless':
                    return { ...item, username, uuid: vlessUuid };
                case 'trojan':
                    return { ...item, username, password: trojanPassword };
                case 'shadowsocks':
                    return {
                        ...item,
                        username,
                        password: ssPassword,
                        cipherType: this.internalService.inbounds.get(item.tag)?.cipherType ?? 0,
                        ivCheck: false,
                    };
                case 'shadowsocks22':
                    return {
                        ...item,
                        username,
                        password: Buffer.from(ssPassword).toString('base64'),
                    };
                case 'hysteria':
                case 'masque':
                    return { ...item, username, password: vlessUuid };
            }
        });
    }

    private addToXray(item: Target) {
        const { tag, username } = item;
        const user = { tag, username, level: 0 };
        const { handler } = this.xtlsApi;
        switch (item.type) {
            case 'trojan':
                return handler.addTrojanUser({ ...user, password: item.password });
            case 'vless':
                return handler.addVlessUser({ ...user, uuid: item.uuid, flow: item.flow });
            case 'shadowsocks':
                return handler.addShadowsocksUser({
                    ...user,
                    password: item.password,
                    cipherType: item.cipherType,
                    ivCheck: false,
                });
            case 'shadowsocks22':
                return handler.addShadowsocks2022User({ ...user, key: item.password });
            case 'hysteria':
                return handler.addHysteriaUser({ ...user, uuid: item.password });
            case 'masque':
                return handler.addMasqueUser({ ...user, password: item.password });
        }
    }

    private async getUserIps(userId: string): Promise<string[] | null> {
        try {
            if (!this.capNetAdminAvailable) {
                return null;
            }

            const userIps = await this.xtlsApi.stats.rawClient.getStatsOnlineIpList({
                name: `user>>>${userId}>>>online`,
                reset: true,
            });

            const ips = Object.keys(userIps.ips);

            return ips;
        } catch (error) {
            if (error && typeof error === 'object' && 'code' in error && error.code === 5) {
                return null;
            }

            this.logger.error(`Failed to get user IPs for user ${userId}: ${error}`);
            return null;
        }
    }

    public async removeOutbound(tag: string): Promise<void> {
        try {
            await this.xtlsApi.handler.rawClient.removeOutbound({
                tag,
            });

            return;
        } catch (error) {
            this.logger.error(error);
            return;
        }
    }
}
