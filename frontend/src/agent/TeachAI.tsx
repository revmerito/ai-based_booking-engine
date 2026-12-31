import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, HelpCircle, Loader2, Pencil, Play, Plus, Trash2, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
    AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
    AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useToast } from '@/components/ui/use-toast';
import { apiClient } from '@/core/api/client';

interface Entry { id: string; title: string; content: string; source_type: string }
interface ExamResult { topic: string; question: string; answer: string; problem: string }
interface Exam { nightly: boolean; running: boolean; finished_at: string | null; results: ExamResult[] }
interface Draft { id?: string; title: string; content: string }

const IDEAS = ['Parking', 'Breakfast time and menu', 'Wi-Fi', 'Pool timings', 'Distance from airport and station',
    'Early check-in', 'Documents needed at check-in', 'Places to visit nearby'];

/** Answers the hotel gives its guest chat, the questions it could not answer, and a test of it. */
export const TeachAI = () => {
    const { toast } = useToast();
    const [entries, setEntries] = useState<Entry[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [draft, setDraft] = useState<Draft | null>(null);
    const [deleting, setDeleting] = useState<Entry | null>(null);
    const [exam, setExam] = useState<Exam | null>(null);
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
        try {
            setEntries(await apiClient.get<Entry[]>('/knowledge-base/', { limit: '200' }));
            setFailed(false);
        } catch {
            setFailed(true);
        }
    }, []);
    const loadExam = useCallback(async () => {
        try {
            setExam(await apiClient.get<Exam>('/knowledge-base/exam'));
        } catch { /* asked again while one is running */ }
    }, []);

    useEffect(() => { load(); loadExam(); }, [load, loadExam]);
    useEffect(() => {
        if (!exam?.running) return;
        const timer = setInterval(loadExam, 5000);
        return () => clearInterval(timer);
    }, [exam?.running, loadExam]);

    /** Runs one change; says so when it fails. */
    const act = async (change: () => Promise<unknown>, done?: string) => {
        setBusy(true);
        try {
            await change();
            if (done) toast({ title: done });
            return true;
        } catch (error) {
            toast({ title: 'That did not work', description: error instanceof Error ? error.message : undefined, variant: 'destructive' });
            return false;
        } finally {
            setBusy(false);
        }
    };

    const save = async () => {
        if (!draft) return;
        const body = { title: draft.title.trim(), content: draft.content.trim() };
        const saved = await act(() => draft.id
            ? apiClient.put(`/knowledge-base/${draft.id}`, body)
            : apiClient.post('/knowledge-base/', body), 'Saved. The guest chat knows it now.');
        if (saved) { setDraft(null); load(); }
    };
    const remove = async (entry: Entry) => {
        setDeleting(null);
        if (await act(() => apiClient.delete(`/knowledge-base/${entry.id}`))) load();
    };
    const startExam = async () => {
        if (await act(() => apiClient.post('/knowledge-base/exam'))) setExam(e => e && { ...e, running: true });
    };
    const setNightly = async (nightly: boolean) => {
        if (await act(() => apiClient.put('/knowledge-base/exam', { nightly }))) setExam(e => e && { ...e, nightly });
    };

    const questions = entries?.filter(e => e.source_type === 'question') ?? [];
    const answers = entries?.filter(e => e.source_type !== 'question') ?? [];
    const unused = IDEAS.filter(idea => !answers.some(a => a.title.toLowerCase() === idea.toLowerCase()));

    const form = draft && (
        <form className="border rounded-xl p-4 space-y-3 bg-muted/30" onSubmit={e => { e.preventDefault(); save(); }}>
            <Input aria-label="Question or topic" placeholder="Question or topic, e.g. Parking" maxLength={200}
                value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} />
            <Textarea aria-label="Answer" autoFocus placeholder="What should the AI tell guests? Any language is fine." rows={4}
                maxLength={2000} value={draft.content} onChange={e => setDraft({ ...draft, content: e.target.value })} />
            <p className="text-xs text-muted-foreground">Guests can read this. Do not write passwords or private numbers.</p>
            <div className="flex gap-2">
                <Button type="submit" size="sm" disabled={busy || !draft.title.trim() || !draft.content.trim()}>Save</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
            </div>
        </form>
    );

    return (
        <CardContent className="flex-1 p-5 overflow-y-auto space-y-8">
            {failed && (
                <div className="text-sm flex items-center gap-3">
                    Could not load your answers. <Button size="sm" variant="outline" onClick={load}>Try again</Button>
                </div>
            )}
            {!entries && !failed && <Loader2 className="h-6 w-6 animate-spin text-muted-foreground mx-auto my-16" />}

            {questions.length > 0 && (
                <section className="space-y-3">
                    <div>
                        <h3 className="font-semibold text-base">Guests asked, AI did not know ({questions.length})</h3>
                        <p className="text-xs text-muted-foreground mt-0.5">Answer once, and the AI answers every next guest.</p>
                    </div>
                    {questions.map(q => draft?.id === q.id ? <div key={q.id}>{form}</div> : (
                        <div key={q.id} className="flex items-center gap-3 border rounded-xl px-4 py-2.5">
                            <HelpCircle size={16} className="text-amber-600 shrink-0" />
                            <span className="text-sm flex-1 min-w-0 break-words">{q.title}</span>
                            <Button size="sm" variant="outline" onClick={() => setDraft({ id: q.id, title: q.title, content: '' })}>Answer</Button>
                            <Button size="icon" variant="ghost" className="h-8 w-8" aria-label={`Remove question ${q.title}`}
                                disabled={busy} onClick={() => remove(q)}><XCircle size={15} /></Button>
                        </div>
                    ))}
                </section>
            )}

            {entries && (
                <section className="space-y-3">
                    <div className="flex items-start justify-between gap-3">
                        <div>
                            <h3 className="font-semibold text-base">What your guest AI knows</h3>
                            <p className="text-xs text-muted-foreground mt-0.5">
                                Rooms, prices and policies come from your settings. Add everything else guests ask about.
                            </p>
                        </div>
                        <Button size="sm" className="shrink-0" onClick={() => setDraft({ title: '', content: '' })}>
                            <Plus size={14} className="mr-1" /> Add answer
                        </Button>
                    </div>
                    {draft && !draft.id && form}
                    {!draft && unused.length > 0 && (
                        <div className="flex flex-wrap gap-2">
                            {unused.map(idea => (
                                <button key={idea} onClick={() => setDraft({ title: idea, content: '' })}
                                    className="text-xs border border-dashed rounded-full px-3 py-1 text-muted-foreground hover:text-foreground hover:border-foreground/40">
                                    + {idea}
                                </button>
                            ))}
                        </div>
                    )}
                    {answers.map(a => draft?.id === a.id ? <div key={a.id}>{form}</div> : (
                        <div key={a.id} className="border rounded-xl px-4 py-3 flex gap-3">
                            <div className="flex-1 min-w-0">
                                <p className="text-sm font-medium break-words">{a.title}</p>
                                <p className="text-sm text-muted-foreground whitespace-pre-wrap break-words">{a.content}</p>
                            </div>
                            <Button size="icon" variant="ghost" className="h-8 w-8" aria-label={`Edit ${a.title}`}
                                onClick={() => setDraft({ id: a.id, title: a.title, content: a.content })}><Pencil size={14} /></Button>
                            <Button size="icon" variant="ghost" className="h-8 w-8" aria-label={`Delete ${a.title}`}
                                onClick={() => setDeleting(a)}><Trash2 size={14} /></Button>
                        </div>
                    ))}
                </section>
            )}

            {exam && (
                <section className="space-y-3">
                    <div className="flex items-start justify-between gap-3">
                        <div>
                            <h3 className="font-semibold text-base">Test your guest AI</h3>
                            <p className="text-xs text-muted-foreground mt-0.5">
                                Asks it what guests ask: prices, photos, a booking, your answers. Nothing is booked.
                                Takes about a minute and counts towards your Dashboard AI limit.
                            </p>
                        </div>
                        <Button size="sm" variant="outline" className="shrink-0" disabled={busy || exam.running} onClick={startExam}>
                            {exam.running ? <Loader2 size={14} className="mr-1 animate-spin" /> : <Play size={14} className="mr-1" />}
                            {exam.running ? 'Testing…' : 'Run test'}
                        </Button>
                    </div>
                    <label className="flex items-center gap-2 text-sm">
                        <Switch checked={exam.nightly} disabled={busy} onCheckedChange={setNightly} />
                        Test every night and notify me if something is wrong
                    </label>
                    {!exam.running && exam.finished_at && (
                        <>
                            <p className="text-sm">
                                <strong>{exam.results.filter(r => !r.problem).length} of {exam.results.length} passed</strong>
                                <span className="text-muted-foreground"> · {new Date(exam.finished_at).toLocaleString()}</span>
                            </p>
                            {exam.results.map((r, i) => (
                                <details key={i} className="border rounded-xl px-4 py-2.5 text-sm" open={!!r.problem}>
                                    <summary className="cursor-pointer">
                                        {r.problem
                                            ? <XCircle size={15} className="inline text-destructive mr-2" aria-label="Failed" />
                                            : <CheckCircle2 size={15} className="inline text-emerald-600 mr-2" aria-label="Passed" />}
                                        <span className="font-medium">{r.topic}</span>
                                        {r.problem && <span className="text-destructive"> · {r.problem}</span>}
                                    </summary>
                                    <p className="mt-2 text-muted-foreground break-words"><strong>Guest:</strong> {r.question}</p>
                                    {r.answer && <p className="mt-1 text-muted-foreground whitespace-pre-wrap break-words"><strong>AI:</strong> {r.answer}</p>}
                                </details>
                            ))}
                        </>
                    )}
                </section>
            )}

            <AlertDialog open={!!deleting} onOpenChange={open => !open && setDeleting(null)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Delete "{deleting?.title}"?</AlertDialogTitle>
                        <AlertDialogDescription>The guest AI will no longer know this answer.</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Keep</AlertDialogCancel>
                        <AlertDialogAction onClick={() => deleting && remove(deleting)}>Delete</AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </CardContent>
    );
};
