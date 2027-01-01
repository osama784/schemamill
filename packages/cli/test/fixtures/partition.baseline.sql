--
-- PostgreSQL database dump (partition baseline)
--

CREATE TABLE public.events (
    id integer NOT NULL,
    region text,
    occurred date NOT NULL
);

CREATE TABLE public.events_2026 (
    id integer NOT NULL,
    region text,
    occurred date NOT NULL
);

CREATE TABLE public.events_rest (
    id integer NOT NULL,
    region text,
    occurred date NOT NULL
);
