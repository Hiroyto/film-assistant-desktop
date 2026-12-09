// The new story modal's two doors, and what it does when the story is not made.
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import NewStoryModal, { titleFromFile } from './NewStoryModal';

const q = (s: string) => document.querySelector(s) as HTMLElement | null;
const pick = (file: File) => fireEvent.change(q('[data-new-story-file]')!, { target: { files: [file] } });

test('a script name reads as a title', () => {
  expect(titleFromFile('My_Film - draft 3.fdx')).toBe('My Film - draft 3');
  expect(titleFromFile('night.FOUNTAIN')).toBe('night');
});

test('two doors; the import door cannot create until a script is picked', () => {
  render(<NewStoryModal isOpen onClose={() => {}} onSubmit={() => {}} />);
  expect(q('[data-new-story-door="scratch"]')!.getAttribute('aria-pressed')).toBe('true');
  expect((q('[data-new-story-create]') as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(q('[data-new-story-door="import"]')!);
  expect((q('[data-new-story-create]') as HTMLButtonElement).disabled).toBe(true);
  pick(new File(['INT. ROOM - DAY'], 'draft.fountain'));
  expect((q('[data-new-story-create]') as HTMLButtonElement).disabled).toBe(false);
  expect(q('[data-new-story-picked]')!.textContent).toContain('draft.fountain');
});

test('a file that is not a script is refused, in words', () => {
  render(<NewStoryModal isOpen onClose={() => {}} onSubmit={() => {}} />);
  pick(new File(['x'], 'notes.docx'));
  expect(screen.getByRole('alert').textContent).toMatch(/not a script file/i);
});

test('an imported story with no title takes the script name, and the file goes with it', async () => {
  const onSubmit = jest.fn().mockResolvedValue(true);
  const onClose = jest.fn();
  render(<NewStoryModal isOpen onClose={onClose} onSubmit={onSubmit} />);
  const file = new File(['INT. ROOM - DAY'], 'Night_Train.fdx');
  pick(file);
  await act(async () => { fireEvent.click(q('[data-new-story-create]')!); });
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ title: 'Night Train', start: 'import', file, workflow: 'freeform' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

test('a story that was not made leaves the modal open, with the script still picked', async () => {
  const onSubmit = jest.fn().mockResolvedValue(false);
  const onClose = jest.fn();
  render(<NewStoryModal isOpen onClose={onClose} onSubmit={onSubmit} />);
  pick(new File(['INT. ROOM - DAY'], 'draft.fdx'));
  await act(async () => { fireEvent.click(q('[data-new-story-create]')!); });
  await waitFor(() => expect(q('[data-new-story-failed]')).not.toBeNull());
  expect(onClose).not.toHaveBeenCalled();
  expect(q('[data-new-story-failed]')!.textContent).toMatch(/title and script are still here/);
  expect(q('[data-new-story-picked]')!.textContent).toContain('draft.fdx');
  expect((q('[data-new-story-create]') as HTMLButtonElement).disabled).toBe(false);
});

test('a create that throws is treated the same way', async () => {
  const onClose = jest.fn();
  render(<NewStoryModal isOpen onClose={onClose} onSubmit={() => Promise.reject(new Error('nope'))} />);
  await act(async () => { fireEvent.click(q('[data-new-story-create]')!); });
  await waitFor(() => expect(q('[data-new-story-failed]')).not.toBeNull());
  expect(onClose).not.toHaveBeenCalled();
});
