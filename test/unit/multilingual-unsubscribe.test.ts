import { describe, expect, it } from 'vitest';

import { assertOutreachUnsubscribe, UNSUBSCRIBE_LINE_RE } from '../../src/engine/safety.js';

const OUTREACH = 'outreach';

function expectAccepted(text: string): void {
  expect(() => assertOutreachUnsubscribe(OUTREACH, text)).not.toThrow();
  expect(UNSUBSCRIBE_LINE_RE.test(text)).toBe(true);
}

describe('multilingual unsubscribe line acceptance', () => {
  it('accepts the Spanish and Portuguese opt-out statements used by CRM follow-up templates', () => {
    expectAccepted(
      'Si prefieren no recibir más correos de nuestra parte, simplemente respondan a este mensaje y dejaremos de contactarlos.',
    );
    expectAccepted(
      'Si ahora no es el momento adecuado, o si prefieren no recibir más correos de nuestra parte, indíquenlo y cerraremos esta conversación.',
    );
    expectAccepted(
      'Se preferirem não receber mais e-mails da nossa parte, basta responder a esta mensagem e deixaremos de entrar em contato.',
    );
    expectAccepted('Si desea darse de baja, responda "unsubscribe" y dejaremos de contactarlo.');
    expectAccepted('Para cancelar la suscripción, responda a este correo.');
    expectAccepted('Caso não queira mais receber, cancele o recebimento ou responda descadastrar.');
  });

  it('keeps accepting English and Chinese markers', () => {
    expectAccepted('To stop receiving these emails, reply unsubscribe.');
    expectAccepted('If you prefer not to hear from us, just opt out.');
    expectAccepted('Do not contact me again.');
    expectAccepted('如需退订，请直接回复本邮件。');
    expectAccepted('我们将停止接收相关邮件的发送。');
  });

  it('still requires an explicit opt-out statement (guard not removed)', () => {
    expect(() =>
      assertOutreachUnsubscribe(OUTREACH, 'Estimado cliente: le envío nuestro catálogo de mangueras.'),
    ).toThrowError(/unsubscribe|opt-out/i);
    expect(UNSUBSCRIBE_LINE_RE.test('cerraremos esta conversa')).toBe(false);
    expect(UNSUBSCRIBE_LINE_RE.test('no es el momento adecuado')).toBe(false);
    expect(UNSUBSCRIBE_LINE_RE.test('agradecemos su atención')).toBe(false);
  });

  it('non-outreach mail types remain exempt from the guard', () => {
    expect(() => assertOutreachUnsubscribe('auto_reply', 'cuerpo sin marcador de baja')).not.toThrow();
  });
});
