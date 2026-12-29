--
-- PostgreSQL database dump (comments target)
--

CREATE SEQUENCE public.invoice_seq
    AS bigint
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

CREATE TABLE public.accounts (
    id integer NOT NULL,
    email text,
    status text
);

CREATE TABLE public.audit (
    id integer NOT NULL,
    note text,
    amount integer,
    CONSTRAINT audit_note_check CHECK (note <> '') NOT ENFORCED,
    CONSTRAINT audit_amount_check CHECK (amount >= 0) NOT ENFORCED
);

CREATE TABLE public.members (
    id integer NOT NULL,
    team_id integer
);

CREATE TABLE public.teams (
    id integer NOT NULL,
    code text
);

CREATE TABLE public.tickets (
    id integer NOT NULL,
    label text
);

CREATE TABLE public.gadgets (
    id integer NOT NULL
);

ALTER TABLE public.tickets ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.tickets_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

ALTER TABLE public.gadgets ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.gadgets_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE MATERIALIZED VIEW public.account_totals AS SELECT count(*) AS n FROM public.accounts WHERE status = 'active' WITH NO DATA;

CREATE VIEW public.active_accounts AS SELECT id,email FROM public.accounts WHERE status = 'active';

CREATE VIEW public.customer_summary AS SELECT id AS account_id, email AS login_email, status AS state FROM public.accounts;

ALTER TABLE ONLY public.audit
    ADD CONSTRAINT audit_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.members
    ADD CONSTRAINT members_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.teams
    ADD CONSTRAINT teams_pkey PRIMARY KEY (id) DEFERRABLE;

ALTER TABLE ONLY public.teams
    ADD CONSTRAINT teams_code_key UNIQUE (code);

ALTER TABLE ONLY public.members
    ADD CONSTRAINT members_team_fkey FOREIGN KEY (team_id) REFERENCES public.teams(id);

CREATE UNIQUE INDEX accounts_email_lookup ON public.accounts USING btree (email, id);

CREATE INDEX accounts_status_idx ON public.accounts USING btree (status);

COMMENT ON TABLE public.accounts IS 'accounts "ledger" \ v2';

COMMENT ON TABLE public.members IS 'member rows';

COMMENT ON COLUMN public.accounts.email IS 'login address (unique)';

COMMENT ON SEQUENCE public.invoice_seq IS 'invoice numbers
(legacy)';

COMMENT ON MATERIALIZED VIEW public.account_totals IS 'totals snapshot';

COMMENT ON SEQUENCE public.tickets_id_seq IS 'ticket ids v2';

COMMENT ON SEQUENCE public.gadgets_id_seq IS 'gadget ids';

COMMENT ON COLUMN public.customer_summary.account_id IS 'account id v2';

COMMENT ON COLUMN public.customer_summary.state IS 'account state';

COMMENT ON INDEX accounts_email_lookup IS 'email lookup v2';

COMMENT ON INDEX accounts_status_idx IS 'status filter v2';

COMMENT ON CONSTRAINT audit_amount_check ON public.audit IS 'amount guard';

COMMENT ON CONSTRAINT audit_note_check ON public.audit IS 'note v2';

COMMENT ON CONSTRAINT members_team_fkey ON public.members IS 'member team';

COMMENT ON CONSTRAINT teams_pkey ON public.teams IS 'team identity';

COMMENT ON CONSTRAINT teams_code_key ON public.teams IS 'team code v2';
