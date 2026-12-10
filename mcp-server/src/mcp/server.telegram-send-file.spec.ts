import { useTestAccounts } from '../domain/test-accounts';
import { MCPServer } from './server';

/**
 * A telegram attachment's `name`/`mimeType` must reach the connector: the
 * connector can only set the document's fileName/fileMime (and thus not send
 * "unnamed" + text/plain) if the MCP forwards them.
 */
function serverWith() {
  const server = Object.create(MCPServer.prototype) as MCPServer;
  const connectorCall = jest.fn(async () => ({ ok: true }));
  useTestAccounts({ telegram: { personal: 'http://tg-personal' } });
  Object.assign(server as unknown as Record<string, unknown>, { connectorCall });
  const any = server as unknown as Record<string, (a: unknown) => Promise<unknown>>;
  return {
    connectorCall,
    sendFile: (args: object) => any.handleTelegramSendFile(args),
  };
}

describe('handleTelegramSendFile', () => {
  it('forwards the attachment name and mimeType to the connector', async () => {
    const { sendFile, connectorCall } = serverWith();
    await sendFile({
      chatId: '123',
      filePath: 'https://s3.e-dani.com/artifacts/lan/qwen4-dgx-spark-125toks-97873b.html',
      fileName: 'qwen4-dgx-spark-125toks.html',
      mimeType: 'text/html',
    });
    expect(connectorCall).toHaveBeenCalledWith(
      'http://tg-personal',
      'POST',
      '/api/v1/messages/media/send',
      expect.objectContaining({
        fileName: 'qwen4-dgx-spark-125toks.html',
        mimeType: 'text/html',
      })
    );
  });
});
