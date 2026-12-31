import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { apiClient } from '@/core/api/client';
import { TeachAI } from '../TeachAI';

vi.mock('@/core/api/client', () => ({ apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

const exam = {
    nightly: false, running: false, finished_at: '2026-12-31T10:00:00Z', results: [
        { topic: 'Real prices', question: 'Cost?', answer: '₹4,000', problem: '' },
        { topic: 'Booking', question: 'Book it', answer: 'Done', problem: 'It did not show the booking card' },
    ],
};

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.get).mockImplementation(async (url: string) => (url.endsWith('/exam') ? exam : [
        { id: 'q1', title: 'Is there parking?', content: '', source_type: 'question' },
        { id: 'a1', title: 'Wi-Fi', content: 'Free everywhere', source_type: 'custom' },
    ]) as never);
});

it('turns a question of a guest into an answer', async () => {
    render(<TeachAI />);
    fireEvent.click(await screen.findByRole('button', { name: 'Answer' }));
    fireEvent.change(screen.getByLabelText('Answer'), { target: { value: 'Free for 40 cars' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(apiClient.put).toHaveBeenCalledWith('/knowledge-base/q1', { title: 'Is there parking?', content: 'Free for 40 cars' }));
});

it('shows what failed in the last test and starts a new one', async () => {
    render(<TeachAI />);
    expect(await screen.findByText('1 of 2 passed')).toBeTruthy();
    expect(screen.getByText(/did not show the booking card/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Run test/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Testing/ })).toHaveProperty('disabled', true));
    expect(apiClient.post).toHaveBeenCalledWith('/knowledge-base/exam');
});
