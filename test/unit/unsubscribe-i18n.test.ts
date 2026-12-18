import { describe, expect, it } from 'vitest';

import { assertOutreachUnsubscribe } from '../../src/engine/safety.js';

describe('outreach unsubscribe line detection', () => {
  it.each([
    ['English unsubscribe', 'To unsubscribe from future emails, reply UNSUBSCRIBE.'],
    ['English opt out', 'Reply STOP to opt out of this outreach.'],
    ['Spanish darse de baja', 'Para darse de baja, responda a este correo con la palabra BAJA.'],
    ['Spanish no desea recibir más', 'Si no desea recibir más mensajes, responda BAJA.'],
    ['Spanish cancelar suscripción', 'Puede cancelar su suscripción en cualquier momento.'],
    ['Spanish HTML', '<a href="https://example.test/unsubscribe">Darse de baja</a>'],
    ['Portuguese cancelar inscrição', 'Para cancelar a inscrição, responda a este e-mail com CANCELAR.'],
    ['Portuguese não deseja receber mais', 'Se não deseja receber mais e-mails, responda SAIR.'],
    ['Portuguese cancelar assinatura', 'Para cancelar sua assinatura, clique aqui.'],
  ])('accepts %s', (_name, text) => {
    expect(() => assertOutreachUnsubscribe('outreach', text)).not.toThrow();
  });

  it('continues to require an explicit unsubscribe instruction', () => {
    expect(() =>
      assertOutreachUnsubscribe('outreach', 'Fabricamos mangueras de baja densidad para duchas.'),
    ).toThrowError(expect.objectContaining({ code: 'UNSUBSCRIBE_LINE_REQUIRED' }));
    expect(() =>
      assertOutreachUnsubscribe('outreach', 'Puede cancelar el pedido cuando lo desee.'),
    ).toThrowError(expect.objectContaining({ code: 'UNSUBSCRIBE_LINE_REQUIRED' }));
  });

  it('does not require an unsubscribe line for transactional mail', () => {
    expect(() => assertOutreachUnsubscribe('confirmation', 'Your sample has shipped.')).not.toThrow();
  });
});
