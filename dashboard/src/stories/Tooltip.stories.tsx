import type { Meta, StoryObj } from '@storybook/react';
import Tooltip, { InfoTooltip } from '../components/Tooltip';

const meta = {
  title: 'Components/Tooltip',
  component: Tooltip,
  tags: ['autodocs'],
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'Hover- and focus-triggered explanation bubble. The trigger receives aria-describedby while the bubble is visible, so a tooltip that carries required context must also be readable on keyboard focus.',
      },
    },
  },
  argTypes: {
    content: { control: 'text' },
    placement: { control: 'inline-radio', options: ['top', 'bottom'] },
  },
} satisfies Meta<typeof Tooltip>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: (args) => (
    <Tooltip {...args}>
      <button type="button" className="rounded-md border border-slate-700 px-3 py-1.5 text-sm">
        Hover or focus me
      </button>
    </Tooltip>
  ),
  args: {
    content: 'Liquidity is pooled per asset on Testnet.',
  },
};

/** Tooltip rendered under the trigger for rows near the top of a panel. */
export const Below: Story = {
  render: (args) => (
    <Tooltip {...args}>
      <span className="cursor-help underline decoration-dotted">SEP-31 quote</span>
    </Tooltip>
  ),
  args: {
    content: 'Firm quotes expire after the validity window returned by the anchor.',
    placement: 'bottom',
  },
};

/** Multi-line explanation inside the bubble. */
export const LongContent: Story = {
  render: (args) => (
    <Tooltip {...args}>
      <button type="button" className="rounded-md border border-slate-700 px-3 py-1.5 text-sm">
        Why is this required?
      </button>
    </Tooltip>
  ),
  args: {
    content:
      'The anchor rejects withdrawals without a destination account that matches the registered asset issuer.',
  },

/**
 * InfoTooltip is the pre-styled help-icon trigger used next to configuration
 * labels; it takes only the explanation text.
 */
export const InfoIcon: StoryObj<typeof InfoTooltip> = {
  render: (args) => (
    <div className="flex items-center gap-2">
      <span className="text-sm text-slate-300">Hot wallet threshold</span>
      <InfoTooltip {...args} />
    </div>
  ),
  args: {
    content: 'Amounts above this ceiling require a second signature before settlement.',
  },
};
