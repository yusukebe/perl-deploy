# The Perl half of the sandbox. src/sandbox/index.ts evaluates this file once, right after an interpreter starts,
# and then calls PerlDeploy::start() once and PerlDeploy::handle() for every request.
# The runtime only passes strings back to JavaScript, so everything called from there returns a string.
package PerlDeploy;
use strict;
use warnings;
use JSON::PP;

my $json = JSON::PP->new->ascii;
my $load;    # returns the PSGI app; set by start()
my $app;     # the PSGI app, once it has been loaded

# start($options_json)
#   entry       file that returns the PSGI app, relative to /app
#   cgi         true to run the *.cgi files in /app instead (see cgi.pl)
#   utc_offset  seconds to add to UTC for localtime(), or undef to leave it alone
sub start {
    my $options = JSON::PP->new->utf8->decode($_[0]);

    # The C library in the Wasm build knows no time zones, so localtime() is always UTC.
    # Replace it with a shifted gmtime() before the app is compiled.
    if (defined(my $offset = $options->{utc_offset})) {
        no warnings 'once';
        *CORE::GLOBAL::localtime = sub (;$) {
            my $time = (@_ ? $_[0] : time) + $offset;
            wantarray ? gmtime($time) : scalar gmtime($time);
        };
    }

    chdir '/app';
    if ($options->{cgi}) {
        # Modules the app brought with -L come first, the bundled CGI.pm last
        unshift @INC, '/app/local/lib/perl5';
        push @INC, '/app/.perl-deploy/lib';
        $load = \&PerlDeploy::CGI::app;
    } else {
        my $entry = $options->{entry};
        unshift @INC, '/app/lib', '/app/local/lib/perl5', '/app';
        # Same as plackup. Mojolicious and others look at this to behave as a PSGI app
        $ENV{PLACK_ENV} ||= 'deployment';
        $load = sub {
            my $loaded = do "/app/$entry";
            die $@ if $@;
            die "cannot read $entry: $!" unless defined $loaded;
            die "$entry did not return a PSGI application (code reference)" unless ref($loaded) eq 'CODE';
            $loaded;
        };
    }
    return 'started';
}

# Load the app without calling it. handle() does this on the first request anyway;
# calling it after a deploy reports compile errors early and keeps the first visitor from waiting.
sub load {
    $app //= $load->();
    return 'loaded';
}

# handle($request_json, $body_hex) calls the PSGI app once and returns the response as a string.
# Bodies travel as hex strings in both directions.
sub handle {
    my $request = JSON::PP->new->utf8->decode($_[0]);

    my $body = pack('H*', $_[1]);
    open my $input, '<', \$body or die "cannot open PSGI input: $!";
    binmode($input, ':raw');

    my %env = (
        REQUEST_METHOD  => $request->{method},
        SCRIPT_NAME     => $request->{script_name},
        PATH_INFO       => $request->{path},
        QUERY_STRING    => $request->{query},
        REQUEST_URI     => $request->{request_uri},
        SERVER_NAME     => $request->{hostname},
        SERVER_PORT     => $request->{port},
        SERVER_PROTOCOL => 'HTTP/1.1',
        REMOTE_ADDR     => $request->{remote_addr},
        CONTENT_LENGTH  => length($body),
        # A CGI convention. Mojolicious and others build https URLs when they see it
        ($request->{scheme} eq 'https' ? (HTTPS => 'on') : ()),
        'psgi.version'      => [1, 1],
        'psgi.url_scheme'   => $request->{scheme},
        'psgi.input'        => $input,
        'psgi.errors'       => \*STDERR,
        'psgi.multithread'  => 0,
        'psgi.multiprocess' => 0,
        'psgi.run_once'     => 0,
        'psgi.streaming'    => 0,
        'psgi.nonblocking'  => 0,
    );
    while (my ($name, $value) = each %{ $request->{headers} }) {
        my $key = uc $name;
        $key =~ tr/-/_/;
        if    ($key eq 'CONTENT_TYPE')   { $env{CONTENT_TYPE} = $value }
        elsif ($key ne 'CONTENT_LENGTH') { $env{"HTTP_$key"} = $value }
    }

    load();
    my $response = $app->(\%env);
    die "streaming and delayed PSGI responses are not supported" unless ref($response) eq 'ARRAY';
    die "PSGI response must have three elements" unless @$response == 3;
    my ($status, $headers, $chunks) = @$response;
    die "PSGI status must be an integer" unless defined($status) && $status =~ /^[1-5][0-9][0-9]$/;
    die "PSGI response headers must be an array reference" unless ref($headers) eq 'ARRAY' && @$headers % 2 == 0;

    my $output = '';
    my $append = sub {
        my $bytes = defined($_[0]) ? "$_[0]" : '';
        utf8::encode($bytes) if utf8::is_utf8($bytes);
        $output .= $bytes;
    };
    if (ref($chunks) eq 'ARRAY') {
        $append->($_) for @$chunks;
    } elsif (ref($chunks) eq 'GLOB') {
        local $/ = \65536;
        while (defined(my $chunk = readline($chunks))) { $append->($chunk) }
        close $chunks;
    } elsif (ref($chunks) && eval { $chunks->can('getline') }) {
        # An object with getline (Mojolicious, IO::Handle and friends).
        # Some return an empty string while they have nothing yet, so give up if that goes on
        my $empty = 0;
        while (defined(my $chunk = $chunks->getline)) {
            if (length $chunk) { $empty = 0; $append->($chunk) }
            elsif (++$empty > 1000) { die "PSGI body did not finish (delayed responses are not supported)" }
        }
        $chunks->close if $chunks->can('close');
    } else {
        die "Unsupported PSGI response body";
    }

    # Status and headers as one line of JSON, then the body as hex. The body stays out of the JSON because
    # encoding a few megabytes with JSON::PP takes more memory than the interpreter has
    return $json->encode({ status => 0 + $status, headers => $headers }) . "\n" . unpack('H*', $output);
}

1;
