import type { Meta, StoryObj } from '@storybook/react';
import TransactionStatusBadge, {
  type TransactionStatus,
} from '../components/TransactionStatusBadge';

const STATUSES: TransactionStatus[] = ['Completed', 'Pending', 'Processing', 'Failed', 'Cancelled'];

const meta = {
  title: 'Components/TransactionStatusBadge',
  component: TransactionStatusBadge,
  tags: ['autodocs'],
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'Status pill for ledger and SEP transactions. Each state pairs a colour, an icon and a `role="status"` label so the meaning is not carried by colour alone. `Processing` spins; the rest are static.',
      },
    },
  },
  argTypes: {
    status: { control: 'inline-radio', options: STATUSES },
    showIcon: { control: 'boolean' },
    className: { control: 'text' },
  },
} satisfies Meta<typeof TransactionStatusBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Completed: Story = {
  args: { status: 'Completed' },
};

export const Pending: Story = {
  args: { status: 'Pending' },
};

export const Processing: Story = {
  args: { status: 'Processing' },
};

export const Failed: Story = {
  args: { status: 'Failed' },
};

export const Cancelled: Story = {
  args: { status: 'Cancelled' },
};

/** Text-only variant for dense table rows where the icon is redundant. */
export const WithoutIcon: Story = {
  args: { status: 'Failed', showIcon: false },
};

/** Every state side by side, as it appears in a history table. */
export const AllStatuses: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-2">
      {STATUSES.map((status) => (
        <TransactionStatusBadge key={status} status={status} />
      ))}
    </div>
  ),
  args: {
    status: 'Completed',
  },
};
