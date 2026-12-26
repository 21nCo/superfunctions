// Two items start with "c", so reaching Cherry takes the second character. The last two have keys without Latin letters,
// which give both the same element id. Shared by every framework's fixture.
export const TYPEAHEAD_FRUITS = [
  ...['Apple', 'Banana', 'Cantaloupe', 'Cherry', 'Date'].map((label) => ({ value: label.toLowerCase(), label })),
  { value: 'груша', label: 'Pear' },
  { value: 'слива', label: 'Red plum' },
];
