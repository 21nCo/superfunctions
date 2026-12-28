# Styling hooks

Every rendered headless part in React, Svelte and Solid carries `data-scope` and `data-part`. The last column lists its other data attributes. One written with `="…"` has a value. Any other is there, without a value, only while it is true. An attribute whose value is not set is left out.

`data-side`, `data-align`, `data-reference-hidden` and `data-escaped` apply once an open popup is placed.

| Primitive | `data-scope` | `data-part` | Other attributes |
| --- | --- | --- | --- |
| Accordion | `accordion` | `root` | `data-orientation="…"`, `data-disabled`, `data-type="…"` |
| Accordion | `accordion` | `item` | `data-state="…"`, `data-disabled`, `data-value="…"` |
| Accordion | `accordion` | `header` | `data-value="…"` |
| Accordion | `accordion` | `trigger` | `data-state="…"`, `data-disabled`, `data-orientation="…"`, `data-value="…"` |
| Accordion | `accordion` | `content` | `data-state="…"`, `data-value="…"` |
| Accordion | `accordion` | `indicator` | `data-state="…"`, `data-value="…"` |
| AlertDialog | `alert-dialog` | `root` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| AlertDialog | `alert-dialog` | `trigger` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| AlertDialog | `alert-dialog` | `portal` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| AlertDialog | `alert-dialog` | `backdrop` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| AlertDialog | `alert-dialog` | `positioner` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| AlertDialog | `alert-dialog` | `content` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| AlertDialog | `alert-dialog` | `title` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| AlertDialog | `alert-dialog` | `description` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| AlertDialog | `alert-dialog` | `cancel` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-autofocus="…"` |
| AlertDialog | `alert-dialog` | `action` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| AlertDialog | `alert-dialog` | `close` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| AngleSlider | `angle-slider` | `root` | `data-state="…"` |
| AngleSlider | `angle-slider` | `track` | `data-state="…"` |
| AngleSlider | `angle-slider` | `thumb` | none |
| AngleSlider | `angle-slider` | `value-text` | `data-value="…"` |
| AngleSlider | `angle-slider` | `hidden-input` | none |
| Autocomplete | `autocomplete` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Autocomplete | `autocomplete` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Autocomplete | `autocomplete` | `control` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Autocomplete | `autocomplete` | `input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Autocomplete | `autocomplete` | `clear` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Autocomplete | `autocomplete` | `positioner` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| Autocomplete | `autocomplete` | `content` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| Autocomplete | `autocomplete` | `item` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"`, `data-highlighted` |
| Autocomplete | `autocomplete` | `empty` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Avatar | `avatar` | `root` | `data-state="…"` |
| Avatar | `avatar` | `image` | `data-state="…"` |
| Avatar | `avatar` | `fallback` | `data-state="…"`, `data-delay="…"` |
| Button | `button` | `root` | `data-state="…"` |
| Button | `button` | `icon` | none |
| Button | `button` | `label` | `data-state="…"` |
| Button | `button` | `spinner` | `data-state="…"` |
| Carousel | `carousel` | `root` | `data-state="…"`, `data-orientation="…"` |
| Carousel | `carousel` | `viewport` | `data-orientation="…"` |
| Carousel | `carousel` | `item` | `data-state="…"` |
| Carousel | `carousel` | `previous` | none |
| Carousel | `carousel` | `next` | none |
| Carousel | `carousel` | `indicator-group` | none |
| Carousel | `carousel` | `indicator` | `data-state="…"` |
| Carousel | `carousel` | `live-region` | `data-message="…"` |
| Checkbox | `checkbox` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Checkbox | `checkbox` | `control` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Checkbox | `checkbox` | `indicator` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Checkbox | `checkbox` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Checkbox | `checkbox` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| CheckboxGroup | `checkbox-group` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| CheckboxGroup | `checkbox-group` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| CheckboxGroup | `checkbox-group` | `item` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| CheckboxGroup | `checkbox-group` | `item-control` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| CheckboxGroup | `checkbox-group` | `item-indicator` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| CheckboxGroup | `checkbox-group` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| CheckboxGroup | `checkbox-group` | `error` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Clipboard | `clipboard` | `root` | `data-state="…"` |
| Clipboard | `clipboard` | `trigger` | none |
| Clipboard | `clipboard` | `status` | `data-state="…"`, `data-message="…"` |
| Collapsible | `collapsible` | `root` | `data-state="…"`, `data-disabled` |
| Collapsible | `collapsible` | `trigger` | `data-state="…"`, `data-disabled` |
| Collapsible | `collapsible` | `content` | `data-state="…"` |
| ColorPicker | `color-picker` | `root` | `data-state="…"`, `data-color-space="…"` |
| ColorPicker | `color-picker` | `label` | none |
| ColorPicker | `color-picker` | `control` | none |
| ColorPicker | `color-picker` | `trigger` | none |
| ColorPicker | `color-picker` | `positioner` | `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| ColorPicker | `color-picker` | `content` | `data-state="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| ColorPicker | `color-picker` | `area` | `data-color-space="…"` |
| ColorPicker | `color-picker` | `area-thumb` | none |
| ColorPicker | `color-picker` | `channel-slider` | `data-channel="…"` |
| ColorPicker | `color-picker` | `channel-input` | `data-channel="…"` |
| ColorPicker | `color-picker` | `swatch` | `data-value="…"` |
| ColorPicker | `color-picker` | `hidden-input` | none |
| Combobox | `combobox` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Combobox | `combobox` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Combobox | `combobox` | `control` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Combobox | `combobox` | `input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Combobox | `combobox` | `trigger` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Combobox | `combobox` | `clear` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Combobox | `combobox` | `positioner` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| Combobox | `combobox` | `content` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| Combobox | `combobox` | `item` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"`, `data-highlighted` |
| Combobox | `combobox` | `item-indicator` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Combobox | `combobox` | `empty` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Combobox | `combobox` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| ContextMenu | `context-menu` | `root` | `data-state="…"`, `data-dir="…"` |
| ContextMenu | `context-menu` | `trigger` | `data-state="…"` |
| ContextMenu | `context-menu` | `positioner` | `data-state="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| ContextMenu | `context-menu` | `content` | `data-state="…"`, `data-active-item="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| ContextMenu | `context-menu` | `item` | `data-highlighted`, `data-disabled`, `data-value="…"` |
| ContextMenu | `context-menu` | `item-indicator` | `data-selected` |
| ContextMenu | `context-menu` | `separator` | none |
| ContextMenu | `context-menu` | `group` | none |
| ContextMenu | `context-menu` | `group-label` | none |
| ContextMenu | `context-menu` | `submenu-trigger` | `data-state="…"`, `data-highlighted`, `data-value="…"` |
| ContextMenu | `context-menu` | `submenu-content` | `data-state="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks: see below the table) |
| DateInput | `date-input` | `root` | `data-state="…"`, `data-locale="…"`, `data-calendar="…"` |
| DateInput | `date-input` | `label` | none |
| DateInput | `date-input` | `segment` | `data-state="…"`, `data-segment="…"` |
| DateInput | `date-input` | `hidden-input` | none |
| DateInput | `date-input` | `error` | `data-message="…"` |
| DatePicker | `date-picker` | `root` | `data-state="…"`, `data-locale="…"`, `data-calendar="…"` |
| DatePicker | `date-picker` | `label` | none |
| DatePicker | `date-picker` | `input` | none |
| DatePicker | `date-picker` | `segment` | none |
| DatePicker | `date-picker` | `trigger` | none |
| DatePicker | `date-picker` | `positioner` | `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| DatePicker | `date-picker` | `content` | `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| DatePicker | `date-picker` | `header` | `data-month="…"` |
| DatePicker | `date-picker` | `previous` | none |
| DatePicker | `date-picker` | `next` | none |
| DatePicker | `date-picker` | `grid` | none |
| DatePicker | `date-picker` | `grid-label` | `data-value="…"` |
| DatePicker | `date-picker` | `cell` | `data-outside` |
| DatePicker | `date-picker` | `cell-trigger` | none |
| DatePicker | `date-picker` | `hidden-input` | none |
| Dialog | `dialog` | `root` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Dialog | `dialog` | `trigger` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Dialog | `dialog` | `portal` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Dialog | `dialog` | `backdrop` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Dialog | `dialog` | `positioner` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Dialog | `dialog` | `content` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Dialog | `dialog` | `title` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Dialog | `dialog` | `description` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Dialog | `dialog` | `close` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Drawer | `drawer` | `root` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-drag="…"` |
| Drawer | `drawer` | `trigger` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-drag="…"` |
| Drawer | `drawer` | `portal` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-drag="…"` |
| Drawer | `drawer` | `backdrop` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-drag="…"` |
| Drawer | `drawer` | `positioner` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-drag="…"` |
| Drawer | `drawer` | `content` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-drag="…"` |
| Drawer | `drawer` | `handle` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-drag="…"` |
| Drawer | `drawer` | `title` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-drag="…"` |
| Drawer | `drawer` | `description` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-drag="…"` |
| Drawer | `drawer` | `close` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-drag="…"` |
| Editable | `editable` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| Editable | `editable` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| Editable | `editable` | `preview` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| Editable | `editable` | `input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| Editable | `editable` | `control` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| Editable | `editable` | `submit` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| Editable | `editable` | `cancel` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| Editable | `editable` | `error` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| Editable | `editable` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| Field | `field` | `root` | `data-state="…"`, `data-disabled` |
| Field | `field` | `label` | `data-disabled` |
| Field | `field` | `control` | `data-state="…"` |
| Field | `field` | `description` | none |
| Field | `field` | `error` | none |
| Field | `field` | `required-indicator` | none |
| Fieldset | `fieldset` | `root` | `data-state="…"` |
| Fieldset | `fieldset` | `legend` | none |
| Fieldset | `fieldset` | `content` | `data-state="…"` |
| Fieldset | `fieldset` | `description` | none |
| Fieldset | `fieldset` | `error` | none |
| FileUpload | `file-upload` | `root` | `data-state="…"`, `data-disabled` |
| FileUpload | `file-upload` | `label` | `data-state="…"`, `data-disabled` |
| FileUpload | `file-upload` | `dropzone` | `data-state="…"`, `data-disabled` |
| FileUpload | `file-upload` | `trigger` | `data-state="…"`, `data-disabled` |
| FileUpload | `file-upload` | `input` | `data-state="…"`, `data-disabled` |
| FileUpload | `file-upload` | `item-group` | `data-state="…"`, `data-disabled` |
| FileUpload | `file-upload` | `item` | `data-state="…"`, `data-disabled`, `data-index="…"` |
| FileUpload | `file-upload` | `item-name` | `data-state="…"`, `data-disabled`, `data-index="…"` |
| FileUpload | `file-upload` | `item-size` | `data-state="…"`, `data-disabled`, `data-index="…"` |
| FileUpload | `file-upload` | `item-delete` | `data-state="…"`, `data-disabled`, `data-index="…"` |
| FileUpload | `file-upload` | `error` | `data-state="…"`, `data-disabled` |
| FileUpload | `file-upload` | `status` | `data-state="…"`, `data-count="…"` |
| FloatingPanel | `floating-panel` | `root` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-interaction="…"` |
| FloatingPanel | `floating-panel` | `trigger` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-interaction="…"` |
| FloatingPanel | `floating-panel` | `positioner` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-interaction="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| FloatingPanel | `floating-panel` | `content` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-interaction="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| FloatingPanel | `floating-panel` | `header` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-interaction="…"` |
| FloatingPanel | `floating-panel` | `title` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-interaction="…"` |
| FloatingPanel | `floating-panel` | `description` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-interaction="…"` |
| FloatingPanel | `floating-panel` | `drag-handle` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-interaction="…"` |
| FloatingPanel | `floating-panel` | `resize-handle` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-interaction="…"`, `data-edge="…"` |
| FloatingPanel | `floating-panel` | `close` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-interaction="…"` |
| Form | `form` | `root` | `data-state="…"`, `data-disabled` |
| Form | `form` | `error-summary` | none |
| Form | `form` | `actions` | `data-disabled` |
| HoverCard | `hover-card` | `root` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| HoverCard | `hover-card` | `trigger` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| HoverCard | `hover-card` | `positioner` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| HoverCard | `hover-card` | `content` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| HoverCard | `hover-card` | `arrow` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| ImageCropper | `image-cropper` | `root` | `data-state="…"`, `data-disabled` |
| ImageCropper | `image-cropper` | `viewport` | `data-state="…"` |
| ImageCropper | `image-cropper` | `image` | `data-state="…"` |
| ImageCropper | `image-cropper` | `crop-area` | `data-state="…"` |
| ImageCropper | `image-cropper` | `handle` | `data-handle="…"` |
| ImageCropper | `image-cropper` | `zoom-control` | none |
| ImageCropper | `image-cropper` | `status` | `data-state="…"` |
| Input | `input` | `root` | `data-state="…"` |
| Listbox | `listbox` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Listbox | `listbox` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Listbox | `listbox` | `content` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Listbox | `listbox` | `item` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Listbox | `listbox` | `item-indicator` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Listbox | `listbox` | `group` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Listbox | `listbox` | `group-label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Listbox | `listbox` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Marquee | `marquee` | `root` | `data-state="…"`, `data-direction="…"`, `data-pause-on-hover`, `data-pause-on-focus` |
| Marquee | `marquee` | `viewport` | none |
| Marquee | `marquee` | `track` | `data-state="…"` |
| Marquee | `marquee` | `item` | none |
| Menu | `menu` | `root` | `data-state="…"`, `data-dir="…"` |
| Menu | `menu` | `trigger` | `data-state="…"` |
| Menu | `menu` | `positioner` | `data-state="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| Menu | `menu` | `content` | `data-state="…"`, `data-active-item="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| Menu | `menu` | `item` | `data-highlighted`, `data-disabled`, `data-value="…"` |
| Menu | `menu` | `item-indicator` | `data-selected` |
| Menu | `menu` | `separator` | none |
| Menu | `menu` | `group` | none |
| Menu | `menu` | `group-label` | none |
| Menu | `menu` | `submenu-trigger` | `data-state="…"`, `data-highlighted`, `data-value="…"` |
| Menu | `menu` | `submenu-content` | `data-state="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks: see below the table) |
| Menubar | `menubar` | `root` | `data-dir="…"` |
| Menubar | `menubar` | `menu` | `data-value="…"` |
| Menubar | `menubar` | `trigger` | `data-state="…"`, `data-value="…"` |
| Menubar | `menubar` | `content` | `data-state="…"` |
| Menubar | `menubar` | `item` | `data-highlighted`, `data-value="…"` |
| Menubar | `menubar` | `submenu-trigger` | `data-state="…"`, `data-value="…"` |
| Menubar | `menubar` | `submenu-content` | `data-state="…"` |
| Meter | `meter` | `root` | `data-state="…"` |
| Meter | `meter` | `label` | `data-value="…"` |
| Meter | `meter` | `track` | none |
| Meter | `meter` | `range` | `data-state="…"` |
| Meter | `meter` | `value-text` | `data-value="…"` |
| NavigationMenu | `navigation-menu` | `root` | `data-orientation="…"`, `data-dir="…"` |
| NavigationMenu | `navigation-menu` | `list` | none |
| NavigationMenu | `navigation-menu` | `item` | `data-value="…"` |
| NavigationMenu | `navigation-menu` | `trigger` | `data-state="…"` |
| NavigationMenu | `navigation-menu` | `content` | `data-state="…"` |
| NavigationMenu | `navigation-menu` | `link` | `data-active` |
| NavigationMenu | `navigation-menu` | `viewport` | `data-state="…"` |
| NavigationMenu | `navigation-menu` | `indicator` | `data-state="…"`, `data-value="…"` |
| NumberInput | `number-input` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| NumberInput | `number-input` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| NumberInput | `number-input` | `control` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| NumberInput | `number-input` | `input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| NumberInput | `number-input` | `increment` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| NumberInput | `number-input` | `decrement` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| NumberInput | `number-input` | `scrubber` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| NumberInput | `number-input` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| NumberInput | `number-input` | `error` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| Pagination | `pagination` | `root` | `data-disabled` |
| Pagination | `pagination` | `list` | none |
| Pagination | `pagination` | `item` | `data-page="…"` |
| Pagination | `pagination` | `page-trigger` | `data-selected`, `data-page="…"` |
| Pagination | `pagination` | `previous` | none |
| Pagination | `pagination` | `next` | none |
| Pagination | `pagination` | `ellipsis` | `data-position="…"` |
| PasswordInput | `password-input` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| PasswordInput | `password-input` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| PasswordInput | `password-input` | `input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| PasswordInput | `password-input` | `visibility-trigger` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| PasswordInput | `password-input` | `strength` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| PasswordInput | `password-input` | `error` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| PinInput | `pin-input` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| PinInput | `pin-input` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| PinInput | `pin-input` | `control` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| PinInput | `pin-input` | `input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| PinInput | `pin-input` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| PinInput | `pin-input` | `error` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-composing` |
| Popover | `popover` | `root` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Popover | `popover` | `anchor` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Popover | `popover` | `trigger` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Popover | `popover` | `positioner` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| Popover | `popover` | `content` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| Popover | `popover` | `title` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Popover | `popover` | `description` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Popover | `popover` | `arrow` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Popover | `popover` | `close` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Progress | `progress` | `root` | `data-state="…"` |
| Progress | `progress` | `label` | `data-value="…"` |
| Progress | `progress` | `track` | none |
| Progress | `progress` | `range` | `data-state="…"` |
| Progress | `progress` | `circle` | `data-state="…"` |
| Progress | `progress` | `value-text` | `data-value="…"` |
| QRCode | `qr-code` | `root` | `data-state="…"`, `data-error-correction="…"` |
| QRCode | `qr-code` | `image` | `data-module-count="…"` |
| QRCode | `qr-code` | `caption` | none |
| RadioGroup | `radio-group` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| RadioGroup | `radio-group` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| RadioGroup | `radio-group` | `item` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| RadioGroup | `radio-group` | `item-control` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| RadioGroup | `radio-group` | `item-indicator` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| RadioGroup | `radio-group` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| RadioGroup | `radio-group` | `error` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| RatingGroup | `rating-group` | `root` | none |
| RatingGroup | `rating-group` | `label` | none |
| RatingGroup | `rating-group` | `control` | none |
| RatingGroup | `rating-group` | `item` | `data-state="…"` |
| RatingGroup | `rating-group` | `item-indicator` | `data-state="…"` |
| RatingGroup | `rating-group` | `hidden-input` | none |
| RatingGroup | `rating-group` | `value-text` | `data-value="…"` |
| ScrollArea | `scroll-area` | `root` | `data-type="…"`, `data-corner` |
| ScrollArea | `scroll-area` | `viewport` | `data-state="…"`, `data-type="…"` |
| ScrollArea | `scroll-area` | `content` | `data-state="…"` |
| ScrollArea | `scroll-area` | `scrollbar` | `data-state="…"`, `data-orientation="…"` |
| ScrollArea | `scroll-area` | `thumb` | `data-state="…"`, `data-orientation="…"` |
| ScrollArea | `scroll-area` | `corner` | `data-state="…"` |
| SegmentGroup | `segment-group` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| SegmentGroup | `segment-group` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| SegmentGroup | `segment-group` | `item` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| SegmentGroup | `segment-group` | `item-text` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| SegmentGroup | `segment-group` | `indicator` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| SegmentGroup | `segment-group` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Select | `select` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Select | `select` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Select | `select` | `control` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Select | `select` | `trigger` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Select | `select` | `value-text` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Select | `select` | `clear` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Select | `select` | `positioner` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| Select | `select` | `content` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| Select | `select` | `item` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Select | `select` | `item-text` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Select | `select` | `item-indicator` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Select | `select` | `group` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Select | `select` | `group-label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Select | `select` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Select | `select` | `native` | `data-disabled`, `data-readonly`, `data-invalid` |
| Separator | `separator` | `root` | `data-orientation="…"`, `data-decorative` |
| SignaturePad | `signature-pad` | `root` | `data-state="…"` |
| SignaturePad | `signature-pad` | `label` | none |
| SignaturePad | `signature-pad` | `canvas` | `data-state="…"`, `data-readonly` |
| SignaturePad | `signature-pad` | `clear` | none |
| SignaturePad | `signature-pad` | `undo` | none |
| SignaturePad | `signature-pad` | `status` | `data-message="…"` |
| SignaturePad | `signature-pad` | `hidden-input` | none |
| Slider | `slider` | `root` | `data-state="…"`, `data-orientation="…"`, `data-dir="…"` |
| Slider | `slider` | `label` | none |
| Slider | `slider` | `control` | `data-orientation="…"` |
| Slider | `slider` | `track` | `data-state="…"`, `data-orientation="…"` |
| Slider | `slider` | `range` | `data-orientation="…"` |
| Slider | `slider` | `thumb` | `data-state="…"`, `data-index="…"`, `data-orientation="…"` |
| Slider | `slider` | `value-text` | `data-value="…"` |
| Slider | `slider` | `hidden-input` | none |
| Splitter | `splitter` | `root` | `data-orientation="…"`, `data-dir="…"` |
| Splitter | `splitter` | `panel` | `data-state="…"`, `data-index="…"` |
| Splitter | `splitter` | `resize-trigger` | `data-state="…"` |
| Splitter | `splitter` | `resize-handle` | `data-state="…"` |
| Steps | `steps` | `root` | `data-state="…"`, `data-orientation="…"` |
| Steps | `steps` | `list` | none |
| Steps | `steps` | `item` | `data-state="…"` |
| Steps | `steps` | `trigger` | `data-state="…"` |
| Steps | `steps` | `indicator` | `data-state="…"` |
| Steps | `steps` | `separator` | `data-state="…"` |
| Steps | `steps` | `content` | none |
| Steps | `steps` | `completed` | none |
| Switch | `switch` | `root` | `data-state="…"`, `data-disabled` |
| Switch | `switch` | `control` | `data-state="…"`, `data-disabled` |
| Switch | `switch` | `thumb` | `data-state="…"`, `data-disabled` |
| Switch | `switch` | `label` | `data-disabled` |
| Switch | `switch` | `hidden-input` | `data-state="…"` |
| Tabs | `tabs` | `root` | `data-orientation="…"`, `data-dir="…"`, `data-disabled` |
| Tabs | `tabs` | `list` | `data-orientation="…"` |
| Tabs | `tabs` | `trigger` | `data-state="…"`, `data-value="…"` |
| Tabs | `tabs` | `content` | `data-state="…"`, `data-value="…"` |
| Tabs | `tabs` | `indicator` | `data-value="…"`, `data-orientation="…"` |
| TagsInput | `tags-input` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| TagsInput | `tags-input` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| TagsInput | `tags-input` | `control` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| TagsInput | `tags-input` | `item` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| TagsInput | `tags-input` | `item-text` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| TagsInput | `tags-input` | `item-delete` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| TagsInput | `tags-input` | `input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| TagsInput | `tags-input` | `clear` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| TagsInput | `tags-input` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| TagsInput | `tags-input` | `error` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Timer | `timer` | `root` | `data-state="…"`, `data-direction="…"` |
| Timer | `timer` | `value` | `data-value="…"` |
| Timer | `timer` | `start` | none |
| Timer | `timer` | `pause` | none |
| Timer | `timer` | `reset` | none |
| Timer | `timer` | `status` | `data-message="…"` |
| Toast | `toast` | `viewport` | `data-state="…"`, `data-placement="…"` |
| Toast | `toast` | `root` | `data-state="…"`, `data-swipe="…"` |
| Toast | `toast` | `title` | `data-value="…"` |
| Toast | `toast` | `description` | `data-value="…"` |
| Toast | `toast` | `action` | `data-toast-id="…"` |
| Toast | `toast` | `close` | none |
| Toggle | `toggle` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| ToggleGroup | `toggle-group` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| ToggleGroup | `toggle-group` | `item` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Toolbar | `toolbar` | `root` | `data-orientation="…"` |
| Toolbar | `toolbar` | `button` | `data-state="…"`, `data-disabled`, `data-value="…"` |
| Toolbar | `toolbar` | `link` | `data-state="…"`, `data-disabled`, `data-value="…"` |
| Toolbar | `toolbar` | `toggle-group` | `data-value="…"` |
| Toolbar | `toolbar` | `separator` | `data-orientation="…"` |
| Tooltip | `tooltip` | `root` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Tooltip | `tooltip` | `trigger` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-disabled` |
| Tooltip | `tooltip` | `positioner` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| Tooltip | `tooltip` | `content` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| Tooltip | `tooltip` | `arrow` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"` |
| Tour | `tour` | `root` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"` |
| Tour | `tour` | `portal` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"` |
| Tour | `tour` | `backdrop` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"` |
| Tour | `tour` | `spotlight` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"` |
| Tour | `tour` | `positioner` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` |
| Tour | `tour` | `content` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"`, `data-side="…"`, `data-align="…"`, `data-reference-hidden`, `data-escaped` (placement hooks apply when no positioner is rendered) |
| Tour | `tour` | `title` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"` |
| Tour | `tour` | `description` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"` |
| Tour | `tour` | `previous` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"` |
| Tour | `tour` | `next` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"`, `data-autofocus="…"` |
| Tour | `tour` | `skip` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"` |
| Tour | `tour` | `close` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"` |
| Tour | `tour` | `progress` | `data-state="…"`, `data-open`, `data-modal`, `data-placement="…"`, `data-step="…"`, `data-phase="…"` |
| TreeView | `tree-view` | `root` | `data-dir="…"` |
| TreeView | `tree-view` | `label` | none |
| TreeView | `tree-view` | `tree` | `data-selection-mode="…"` |
| TreeView | `tree-view` | `item` | `data-state="…"`, `data-selected`, `data-status="…"`, `data-loading` |
| TreeView | `tree-view` | `item-trigger` | `data-state="…"` |
| TreeView | `tree-view` | `item-text` | none |
| TreeView | `tree-view` | `branch` | `data-state="…"` |
| TreeView | `tree-view` | `indicator` | `data-state="…"` |
| Badge | `badge` | `root` | `data-state="…"`, `data-variant="…"` |
| Breadcrumb | `breadcrumb` | `root` | `data-state="…"` |
| Breadcrumb | `breadcrumb` | `list` | `data-state="…"` |
| Breadcrumb | `breadcrumb` | `item` | `data-state="…"` |
| Breadcrumb | `breadcrumb` | `link` | `data-state="…"` |
| Breadcrumb | `breadcrumb` | `page` | `data-state="…"` |
| Breadcrumb | `breadcrumb` | `separator` | `data-state="…"` |
| Breadcrumb | `breadcrumb` | `ellipsis` | `data-state="…"` |
| Card | `card` | `root` | `data-state="…"`, `data-elevated` |
| Card | `card` | `header` | `data-state="…"` |
| Card | `card` | `title` | `data-state="…"` |
| Card | `card` | `description` | `data-state="…"` |
| Card | `card` | `action` | `data-state="…"` |
| Card | `card` | `content` | `data-state="…"` |
| Card | `card` | `footer` | `data-state="…"` |
| Command | `command` | `root` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Command | `command` | `label` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Command | `command` | `input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Command | `command` | `list` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Command | `command` | `empty` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Command | `command` | `loading` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| Command | `command` | `group` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Command | `command` | `group-heading` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Command | `command` | `item` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"`, `data-highlighted` |
| Command | `command` | `item-indicator` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Command | `command` | `separator` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Command | `command` | `shortcut` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid`, `data-value="…"` |
| Command | `command` | `hidden-input` | `data-state="…"`, `data-disabled`, `data-readonly`, `data-invalid` |
| InputGroup | `input-group` | `root` | `data-state="…"`, `data-disabled`, `data-invalid` |
| InputGroup | `input-group` | `addon` | `data-state="…"`, `data-disabled`, `data-invalid` |
| InputGroup | `input-group` | `text` | `data-state="…"`, `data-disabled`, `data-invalid` |
| InputGroup | `input-group` | `control` | `data-state="…"`, `data-disabled`, `data-invalid` |
| InputGroup | `input-group` | `input` | `data-state="…"`, `data-disabled`, `data-invalid` |
| InputGroup | `input-group` | `textarea` | `data-state="…"`, `data-disabled`, `data-invalid` |
| InputGroup | `input-group` | `button` | `data-state="…"`, `data-disabled`, `data-invalid` |
| Skeleton | `skeleton` | `root` | `data-state="…"` |
| Table | `table` | `root` | `data-state="…"`, `data-striped` |
| Table | `table` | `table` | `data-state="…"`, `data-striped` |
| Table | `table` | `header` | `data-state="…"`, `data-striped` |
| Table | `table` | `body` | `data-state="…"`, `data-striped` |
| Table | `table` | `footer` | `data-state="…"`, `data-striped` |
| Table | `table` | `row` | `data-state="…"`, `data-striped` |
| Table | `table` | `head` | `data-state="…"`, `data-striped` |
| Table | `table` | `cell` | `data-state="…"`, `data-striped` |
| Table | `table` | `caption` | `data-state="…"`, `data-striped` |
| Textarea | `textarea` | `root` | `data-state="…"`, `data-resize="…"` |

A `submenu-content` part has the placement hooks only while `@uifn/dom` positions that element itself:

- In ContextMenu, while the open menu is taller than the viewport and the binding caps its height. The part must be the outermost absolutely or fixed positioned element of the open submenu. The hooks are absent when your styles keep control of the menu's height or overflow, or already fix the part to the viewport.
- In ContextMenu and Menu, when the `submenus` option of `@uifn/dom` lists the part without a positioner.
