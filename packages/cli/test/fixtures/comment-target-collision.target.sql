CREATE TABLE public.t1 (a integer);
CREATE TABLE public.t2 (b integer, c integer);
CREATE INDEX ON public.t1 (a);
CREATE INDEX t1_a_idx ON public.t2 (c);
COMMENT ON INDEX public.t1_a_idx IS 'note two';
