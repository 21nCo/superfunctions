// The third choice is disabled. Shared by every framework's fixture.
export const ARROW_CHOICES = [
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Medium' },
  { value: 'large', label: 'Large', disabled: true },
  { value: 'extra-large', label: 'Extra large', nativeDisabled: true },
  { value: 'huge', label: 'Huge' },
];
export const ARROW_FRUITS = ['Apple', 'Banana', 'Cherry'].map((label) => ({ value: label.toLowerCase(), label }));
