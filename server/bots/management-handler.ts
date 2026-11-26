import type { Locale } from '../../shared/settings.ts';
import type { CardAction, CardActionResponse } from '../core/types.ts';
import { logDiagnostic } from '../diag/log.ts';
import { managementEn } from '../../shared/i18n/en.ts';
import { managementZhCN } from '../../shared/i18n/zh-CN.ts';
import { managementConfirmCard, managementListCard } from './management-cards.ts';
import type { ManagementContext, ManagementService } from './management.ts';

type Service = Pick<ManagementService, 'list' | 'prepare' | 'bindConfirmation' | 'confirm' | 'cancel' | 'enable'>;
type Identity = { appId: string; openId: string; verifiedAt: string } | null;
type Ports = { appId: string; locale: Locale; identity(): Identity; service: Service;
  send(owner: string, card: object): Promise<{ messageId: string; chatId: string }>;
  update(messageId: string, card: object): Promise<void>;
};

type Card = { owner: string; verifiedAt: string; chatId: string; kind: 'list' | 'confirmation'; token?: string; listId?: string };
export function createManagementHandler(ports: Ports) {
  const cards = new Map<string, Card>();
  const remember = (messageId: string, card: Card) => {
    while (cards.size >= 1000) cards.delete(cards.keys().next().value!);
    cards.set(messageId, card);
  };
  const t = ports.locale === 'en' ? managementEn : managementZhCN;
  const denied = (): CardActionResponse => ({ toast: { type: 'error', content: t.unavailable } });
  const identityValid = (owner: string, verifiedAt?: string) => {
    const identity = ports.identity();
    return !!identity && identity.appId === ports.appId && identity.openId === owner && !!identity.verifiedAt &&
      (verifiedAt === undefined || identity.verifiedAt === verifiedAt);
  };
  const context = (ownerOpenId: string, chatId: string, messageId: string, verifiedAt: string): ManagementContext =>
    ({ managerAppId: ports.appId, ownerOpenId, chatId, messageId, privateChat: true, verifiedAt });
  async function menu(event: { eventKey: string; operatorOpenId: string }) {
    if (event.eventKey !== 'list_bots' || !identityValid(event.operatorOpenId)) return;
    const verifiedAt = ports.identity()!.verifiedAt;
    const delivery = await ports.send(event.operatorOpenId, { schema: '2.0', body: { elements: [{ tag: 'div', text: { tag: 'plain_text', content: t.loading } }] } });
    if (!delivery.messageId || !delivery.chatId || !identityValid(event.operatorOpenId, verifiedAt)) throw new Error('List delivery unavailable');
    const ctx = context(event.operatorOpenId, delivery.chatId, delivery.messageId, verifiedAt);
    const page = await ports.service.list(ctx);
    if (!identityValid(event.operatorOpenId, verifiedAt)) throw new Error('Identity changed');
    await ports.update(delivery.messageId, managementListCard(page.rows, { ...page, locale: ports.locale }));
    if (!identityValid(event.operatorOpenId, verifiedAt)) throw new Error('Identity changed');
    remember(delivery.messageId, { owner: event.operatorOpenId, verifiedAt, chatId: delivery.chatId, kind: 'list' });
  }
  async function action(input: CardAction): Promise<CardActionResponse> {
    const card = cards.get(input.messageId);
    if (!card || card.owner !== input.operatorOpenId || card.chatId !== input.chatId || !identityValid(card.owner, card.verifiedAt) ||
        !input.value || typeof input.value !== 'object' || Array.isArray(input.value)) return denied();
    const value = input.value as Record<string, unknown>;
    const ctx = context(card.owner, card.chatId, input.messageId, card.verifiedAt);
    try {
      if (card.kind === 'confirmation' && (value.action === 'confirm' || value.action === 'cancel') && value.token === card.token) {
        if (value.action === 'confirm') await ports.service.confirm(ctx, card.token!);
        else await ports.service.cancel(ctx, card.token!);
        if (value.action === 'confirm' && card.listId && identityValid(card.owner, card.verifiedAt)) {
          try {
            const page = await ports.service.list(context(card.owner, card.chatId, card.listId, card.verifiedAt));
            if (!identityValid(card.owner, card.verifiedAt)) return denied();
            await ports.update(card.listId, managementListCard(page.rows, { ...page, locale: ports.locale }));
          } catch {
            logDiagnostic('INTERNAL', { operation: 'bot.managementRefresh' });
            return { toast: { type: 'info', content: t.doneRefresh } };
          }
        }
        return { toast: { type: 'info', content: t.done } };
      }
      if (card.kind !== 'list') return denied();
      if (value.action === 'page' && typeof value.token === 'string') {
        const page = await ports.service.list(ctx, value.token);
        if (!identityValid(card.owner, card.verifiedAt)) return denied();
        return { card: { type: 'raw', data: managementListCard(page.rows, { ...page, locale: ports.locale }) } };
      }
      if (typeof value.appId !== 'string' || typeof value.generation !== 'string') return denied();
      if (value.action === 'enable') {
        await ports.service.enable(ctx, value.appId, value.generation);
        try {
          const page = await ports.service.list(ctx);
          if (!identityValid(card.owner, card.verifiedAt)) return denied();
          const data = managementListCard(page.rows, { ...page, locale: ports.locale });
          await ports.update(input.messageId, data);
          if (!identityValid(card.owner, card.verifiedAt)) return denied();
          return { card: { type: 'raw', data }, toast: { type: 'info', content: t.enabled } };
        } catch { logDiagnostic('INTERNAL', { operation: 'bot.managementRefresh' }); return { toast: { type: 'info', content: t.enabledRefresh } }; }
      }
      if (value.action !== 'disable' && value.action !== 'delete') return denied();
      // Resolve the name from an authorized page, never from button data.
      let page = await ports.service.list(ctx);
      let row = page.rows.find(item => item.appId === value.appId && item.generation === value.generation);
      while (!row && page.nextToken) { page = await ports.service.list(ctx, page.nextToken); row = page.rows.find(item => item.appId === value.appId && item.generation === value.generation); }
      if (!row) return denied();
      const prepared = await ports.service.prepare(ctx, value.action, value.appId, value.generation);
      if (!identityValid(card.owner, card.verifiedAt)) return denied();
      const confirmation = await ports.send(card.owner, managementConfirmCard({ action: value.action, token: prepared.token, name: row.name, locale: ports.locale,
        inFlightCount: prepared.inFlightCount }));
      if (!identityValid(card.owner, card.verifiedAt) || confirmation.chatId !== card.chatId || !confirmation.messageId) throw new Error('Confirmation delivery unavailable');
      await ports.service.bindConfirmation(ctx, prepared.token, confirmation.messageId);
      if (!identityValid(card.owner, card.verifiedAt)) return denied();
      remember(confirmation.messageId, { ...card, kind: 'confirmation', token: prepared.token, listId: input.messageId });
      return { toast: { type: 'info', content: t.confirmNewCard } };
    } catch { logDiagnostic('INTERNAL', { operation: 'bot.managementAction' }); return denied(); }
  }
  return { menu, action, owns: (id: string) => cards.has(id) };
}
