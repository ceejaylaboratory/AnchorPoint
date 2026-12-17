import type { Meta, StoryObj } from '@storybook/react';
import { CopyableText } from '../components/CopyableText';

const PUBLIC_KEY = 'GBRPYHIL2CI3FNQ4BXLFMNDLFIMPKVDTLVYS6KDRVREKMY47M0000000';
const TX_HASH = '5c8f7f9f4b2d4e1f9a6d3b0c8e7f2a1d6b5c4e3f2a1b0c9d8e7f6a5b4c3d2e1f';

const meta = {
  title: 'Components/CopyableText',
  component: CopyableText,
  tags: ['autodocs'],
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'Truncated identifier with an inline copy control. Only the shortened form is rendered; the full value lives in the title tooltip and in the clipboard write, which is refused when the string looks like key material. Use this for addresses, hashes and event payloads.',
      },
    },
  },
  argTypes: {
    value: { control: 'text' },
    label: { control: 'text' },
    truncate: { control: 'boolean' },
    className: { control: 'text' },
  },
} satisfies Meta<typeof CopyableText>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: {
    value: PUBLIC_KEY,
    label: 'Public key',
  },
};

/** Longest realistic value: the tail still identifies the transaction. */
export const TransactionHash: Story = {
  args: {
    value: TX_HASH,
    label: 'Transaction hash',
  },
};

/** Short values are shown in full, so nothing is lost by truncating. */
export const ShortValue: Story = {
  args: {
    value: 'USDC',
    label: 'Asset code',
  },
};

/** Full value rendered, for panels that already wrap onto several lines. */
export const WithoutTruncation: Story = {
  args: {
    value: PUBLIC_KEY,
    label: 'Destination account',
    truncate: false,
  },
};

/**
 * A secret-shaped string is not a display concern, but it documents the guard:
 * the control reports "Copy failed" instead of putting key material on the
 * clipboard.
 */
export const SecretShapedValue: Story = {
  args: {
    value: 'SBRPYHIL2CI3FNQ4BXLFMNDLFIMPKVDTLVYS6KDRVREKMY47M0000000',
    label: 'Secret seed',
  },
};
