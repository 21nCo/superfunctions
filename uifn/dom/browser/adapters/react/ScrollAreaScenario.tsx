import React from 'react';
import { ScrollArea } from '@uifn/react';

export function ScrollAreaScenario() {
  return (
    <ScrollArea data-part="root">
      <ScrollArea.Viewport data-part="viewport">
        <ScrollArea.Content data-part="content">Scrollable content</ScrollArea.Content>
      </ScrollArea.Viewport>
      <ScrollArea.Scrollbar value="vertical" data-part="scrollbar"><ScrollArea.Thumb value="vertical" data-part="thumb" /></ScrollArea.Scrollbar>
      <ScrollArea.Scrollbar value="horizontal" data-part="scrollbar"><ScrollArea.Thumb value="horizontal" data-part="thumb" /></ScrollArea.Scrollbar>
      <ScrollArea.Corner data-part="corner" />
    </ScrollArea>
  );
}
