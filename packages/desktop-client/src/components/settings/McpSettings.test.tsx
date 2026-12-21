import { sendCatch } from '@actual-app/core/platform/client/connection';
import { render, screen } from '@testing-library/react';
import { vi } from 'vitest';

import { useServerURL } from '#components/ServerContext';
import { TestProviders } from '#mocks';

import { McpSettings } from './McpSettings';

vi.mock('#components/ServerContext', () => ({
  useServerURL: vi.fn(),
}));

vi.mock('@actual-app/core/platform/client/connection', () => ({
  sendCatch: vi.fn(),
}));

describe('McpSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(sendCatch).mockResolvedValue({ error: undefined, data: [] });
  });

  it('does not render when serverURL is not set', () => {
    vi.mocked(useServerURL).mockReturnValue('');

    const { container } = render(<McpSettings />, { wrapper: TestProviders });

    expect(container.firstChild).toBeNull();
  });

  it.each(['https://nofinances.com', 'https://nofinances.com/'])(
    'renders 1-click Connect in Gemini link for %s',
    async serverUrl => {
      vi.mocked(useServerURL).mockReturnValue(serverUrl);

      render(<McpSettings />, { wrapper: TestProviders });

      const geminiLink = await screen.findByRole('link', {
        name: /connect in gemini/i,
      });
      expect(geminiLink).toHaveAttribute(
        'href',
        'https://gemini.google.com/customize/connectors?mcp_url=https:%2F%2Fnofinances.com%2Fmcp',
      );
      expect(geminiLink).toHaveAttribute('target', '_blank');
      expect(geminiLink).toHaveAttribute('rel', 'noopener noreferrer');
    },
  );
});
