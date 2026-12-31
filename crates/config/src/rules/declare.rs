/// Declares settings: each field's type, and after `=` the rule it follows.
///
/// `..name: Type` takes in the fields of other settings. `check function` runs a check on the
/// whole of it.
macro_rules! settings {
    ($(
        $(#[$meta:meta])*
        pub struct $name:ident {
            $($body:tt)*
        }
        $(check $check:path;)*
    )*) => {$(
        settings!(@fields [$(#[$meta])* $name] [$($check)*] [] [] $($body)*);
    )*};

    (@fields $head:tt $checks:tt [$($out:tt)*] [$($rules:tt)*]
        $(#[$meta:meta])* pub $field:ident: $type:ty = $rule:expr, $($rest:tt)*
    ) => {
        settings!(@fields $head $checks
            [$($out)* $(#[$meta])* pub $field: $type,]
            [$($rules)* vec![(stringify!($field).trim_start_matches("r#"), $rule)],]
            $($rest)*);
    };
    (@fields $head:tt $checks:tt [$($out:tt)*] [$($rules:tt)*]
        $(#[$meta:meta])* pub ..$field:ident: $type:ty, $($rest:tt)*
    ) => {
        settings!(@fields $head $checks
            [$($out)* $(#[$meta])* #[serde(flatten)] pub $field: $type,]
            [$($rules)* <$type as $crate::rules::Settings>::fields(),]
            $($rest)*);
    };
    (@fields [$(#[$meta:meta])* $name:ident] [$($check:path)*] [$($out:tt)*] [$($rules:tt)*]) => {
        $(#[$meta])*
        #[derive(Clone, Debug, PartialEq, ::serde::Serialize, ::serde::Deserialize)]
        pub struct $name { $($out)* }

        impl $crate::rules::Settings for $name {
            fn fields() -> Vec<(&'static str, $crate::rules::Rule)> {
                let groups: Vec<Vec<(&'static str, $crate::rules::Rule)>> = vec![$($rules)*];
                groups.into_iter().flatten().collect()
            }

            fn checks(rule: $crate::rules::Rule) -> $crate::rules::Rule {
                rule $(.check::<$name>($check))*
            }

            fn shared() -> &'static $crate::rules::Rule {
                static RULE: $crate::rules::Kept = $crate::rules::Kept::new(|| {
                    $name::checks($crate::rules::object($name::fields()))
                });
                &RULE
            }
        }
    };
}

/// Declares settings of several kinds, told apart by their `type`.
macro_rules! variants {
    ($(
        $(#[$meta:meta])*
        pub enum $name:ident {
            $($(#[$variant_meta:meta])* $variant:ident($type:ty),)*
        }
    )*) => {$(
        $(#[$meta])*
        #[derive(Clone, Debug, PartialEq, ::serde::Serialize, ::serde::Deserialize)]
        #[serde(tag = "type")]
        pub enum $name {
            $($(#[$variant_meta])* $variant($type),)*
        }

        impl $name {
            pub fn kind(&self) -> &'static str {
                match self {
                    $(Self::$variant(_) => stringify!($variant),)*
                }
            }

            #[allow(dead_code)]
            pub(crate) fn rule() -> $crate::rules::Rule {
                static RULE: $crate::rules::Kept =
                    $crate::rules::Kept::new(|| $name::rule_with(Vec::new));
                $crate::rules::Rule::shared(|| &RULE)
            }

            /// The rule for something that has these settings and `shared` ones.
            #[allow(dead_code)]
            pub(crate) fn rule_with(
                shared: fn() -> $crate::rules::Fields,
            ) -> $crate::rules::Rule {
                $crate::rules::variants(vec![$((
                    stringify!($variant),
                    $crate::rules::variant::<$type>(stringify!($variant), shared()),
                ),)*])
            }
        }
    )*};
}

/// Declares a setting with a fixed list of choices, and how each is saved if not by its name.
macro_rules! choices {
    ($(
        $(#[$meta:meta])*
        pub enum $name:ident {
            $($(#[$choice_meta:meta])* $choice:ident $(= $saved:literal)?,)*
        }
    )*) => {$(
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, ::serde::Serialize, ::serde::Deserialize)]
        pub enum $name {
            $($(#[$choice_meta])* $(#[serde(rename = $saved)])? $choice,)*
        }

        #[allow(dead_code)]
        impl $name {
            pub const ALL: &[Self] = &[$(Self::$choice,)*];

            pub(crate) fn rule() -> $crate::rules::Rule {
                $crate::rules::one_of(Self::ALL)
            }
        }
    )*};
}

pub(crate) use {choices, settings, variants};
