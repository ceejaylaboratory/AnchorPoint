import type { Meta, StoryObj } from '@storybook/react';
import { AlertTriangle } from 'lucide-react';
import { Modal } from '../components/Modal';

const meta = {
  title: 'Components/Modal',
  component: Modal,
  tags: ['autodocs'],
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'Accessible dialog: role="dialog" with aria-modal, focus moved in and trapped while open, Escape/backdrop close, and aria-hidden background. Always give it a `title` (or keep the accessible name via `hideTitle` plus `description`).',
      },
    },
  },
  argTypes: {
    isOpen: { control: 'boolean' },
    title: { control: 'text' },
    description: { control: 'text' },
    size: { control: 'inline-radio', options: ['sm', 'md', 'lg'] },
    hideTitle: { control: 'boolean' },
    closeOnBackdropClick: { control: 'boolean' },
    preventClose: { control: 'boolean' },
  },
} satisfies Meta<typeof Modal>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Standard confirm dialog with a footer action row. */
export const Default: Story = {
  args: {
    isOpen: true,
    title: 'Confirm withdrawal',
    description: 'Review the destination account before signing the transaction.',
    onClose: () => undefined,
    footer: (
      <div className="flex justify-end gap-2">
        <button type="button" className="rounded-md border border-slate-700 px-3 py-1.5 text-sm">
          Cancel
        </button>
        <button type="button" className="rounded-md bg-primary px-3 py-1.5 text-sm text-white">
          Confirm
        </button>
      </div>
    ),
  },
};

/** Compact dialog for a single decision. */
export const Small: Story = {
  args: {
    isOpen: true,
    title: 'Discard draft',
    description: 'Your changes will be lost.',
    size: 'sm',
    onClose: () => undefined,
  },
};

/** Wide dialog for dense content such as tables or receipts. */
export const LargeWithContent: Story = {
  render: (args) => (
    <Modal {...args} size="lg">
      <p className="text-sm text-slate-300">
        Scrollable body content goes here — the dialog keeps focus trapped and
        restores it to the trigger on close.
      </p>
    </Modal>
  ),
  args: {
    isOpen: true,
    title: 'Transaction receipt',
    onClose: () => undefined,
  },
};

/** In-flight state: close attempts are routed to `onCloseBlocked` instead. */
export const BlockingClose: Story = {
  args: {
    isOpen: true,
    title: 'Submitting to the anchor',
    description: 'Keep this dialog open until the transaction is staged.',
    preventClose: true,
    closeOnBackdropClick: false,
    onClose: () => undefined,
    onCloseBlocked: () => undefined,
    icon: <AlertTriangle size={16} className="text-amber-400" aria-hidden="true" />,
  },
};
