--
-- PostgreSQL database dump (partition target)
--

CREATE TABLE public.events (
    id integer NOT NULL,
    region text,
    occurred date NOT NULL
) PARTITION BY RANGE (occurred);

CREATE TABLE public.events_2026 PARTITION OF public.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');

CREATE TABLE public.events_rest (
    id integer NOT NULL,
    region text,
    occurred date NOT NULL
);

ALTER TABLE ONLY public.events ATTACH PARTITION public.events_rest DEFAULT;
