import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import AssetDropdown, { type AssetOption } from '../components/AssetDropdown';

const OPTIONS: AssetOption[] = [
  { code: 'USDC', name: 'USD Coin', subtitle: 'Issuer GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' },
  { code: 'EURT', name: 'Euro Tether', subtitle: 'Issuer GASVHJPJ5XSQCCSL5VFZQFRWK7OITJIE5K2TGBWBBPLMGHSUXH6BAAAA' },
  { code: 'ARST', name: 'Argentine Peso', subtitle: 'Issuer GDGOTQTVF6X29FCZGIZMGGVN45R3X7G4ZT4QZ4RQ5G4RQ5G4RQ5G4RQ5' },
];

const meta = {
  title: 'Components/AssetDropdown',
  component: AssetDropdown,
  tags: ['autodocs'],
  parameters: {
    docs: {
      description: {
        component:
          'Labelled, keyboard-operable asset picker used by the deposit, withdrawal and swap forms. It is fully controlled: the owner owns `value` and `onChange`, which keeps form libraries and validation in charge of the selection.',
      },
    },
  },
  argTypes: {
    label: { control: 'text' },
    value: { control: false },
    options: { control: false },
    onChange: { action: 'changed' },
  },
} satisfies Meta<typeof AssetDropdown>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Interactive demo: the story owns the selection so the menu can be opened. */
export const Default: Story = {
  render: (args) => {
    const AssetDropdownDemo = () => {
      const [value, setValue] = useState('USDC');
      return <AssetDropdown {...args} value={value} onChange={setValue} />;
    };
    return <AssetDropdownDemo />;
  },
  args: {
    label: 'Asset',
    options: OPTIONS,
    value: 'USDC',
    onChange: () => undefined,
  },
};

/** A single supported asset still renders the selector for consistency. */
export const SingleOption: Story = {
  render: (args) => {
    const SingleOptionDemo = () => {
      const [value, setValue] = useState('USDC');
      return <AssetDropdown {...args} value={value} onChange={setValue} />;
    };
    return <SingleOptionDemo />;
  },
  args: {
    label: 'Asset',
    options: [OPTIONS[0]],
    value: 'USDC',
    onChange: () => undefined,
  },
};

/** Disabled-looking empty state: no options means nothing can be selected. */
export const NoAssets: Story = {
  args: {
    label: 'Asset',
    options: [],
    value: '',
    onChange: () => undefined,
  },
};
