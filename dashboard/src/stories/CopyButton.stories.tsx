import type { Meta, StoryObj } from '@storybook/react';
import { CopyButton } from '../components/Common/CopyButton';

const PUBLIC_KEY = 'GBRPYHIL2CI3FNQ4BXLFMNDLFIMPKVDTLVYS6KDRVREKMY47M0000000';
const TX_HASH = '5c8f7f9f4b2d4e1f9a6d3b0c8e7f2a1d6b5c4e3f2a1b0c9d8e7f6a5b4c3d2e1f';

const meta = {
  title: 'Components/CopyButton',
  component: CopyButton,
  tags: ['autodocs'],
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'Icon-only copy affordance with a transient confirmation bubble and a polite live-region announcement. Shared by the address, hash and event-log rows. The value is written through the clipboard guard in `src/lib/clipboard.ts`, so a secret-shaped string is refused instead of copied.',
      },
    },
  },
  argTypes: {
    value: { control: 'text' },
    label: { control: 'text' },
    className: { control: 'text' },
  },
} satisfies Meta<typeof CopyButton>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Default state: idle icon, announces "Public key copied to clipboard." on success. */
export const Default: Story = {
  args: {
    value: PUBLIC_KEY,
    label: 'Public key',
  },
};

/** Long Stellar identifier, as used next to a shortened address. */
export const LongAddress: Story = {
  args: {
    value: PUBLIC_KEY,
    label: 'Destination account',
  },
};

/** Transaction hash copy control. */
export const TransactionHash: Story = {
  args: {
    value: TX_HASH,
    label: 'Transaction hash',
  },
};

/** Custom spacing/colour classes supplied by the host layout. */
export const CustomStyling: Story = {
  args: {
    value: PUBLIC_KEY,
    label: 'Public key',
    className: 'bg-slate-800',
  },
};
